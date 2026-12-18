//! 在 ESM 链接阶段只分析静态导出。CommonJS 代码在执行阶段由共享的 require 缓存加载。
use crate::{
    config::Configs,
    packages::{Packages, builtin_source},
};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{Visit, walk},
    parser::{ParseOptions, Parser},
    semantic::SemanticBuilder,
    span::SourceType,
};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    path::Path,
};

// import 声明会提升到模块作用域。追加在尾部以保留原始行列和 Source Map。
pub const REQUIRE_IMPORT: &str = "\nimport require from 'gelato:require';\n";

#[derive(Clone, Default)]
pub struct Analysis {
    commonjs: bool,
    needs_require: bool,
    names: BTreeSet<String>,
    forwards: Vec<String>,
}

fn is_module_exports(expr: &Expression<'_>) -> bool {
    expr.as_member_expression().is_some_and(|member| {
        member.object().is_specific_id("module")
            && member
                .static_property_name()
                .is_some_and(|v| v == "exports")
    })
}
fn is_exports(expr: &Expression<'_>) -> bool {
    expr.is_specific_id("exports") || is_module_exports(expr)
}
fn required<'a>(expr: &'a Expression<'_>) -> Option<&'a str> {
    if let Expression::CallExpression(call) = expr.get_inner_expression()
        && call.callee.is_specific_id("require")
        && let [Argument::StringLiteral(name)] = call.arguments.as_slice()
    {
        return name.value.as_str();
    }
    None
}

impl Analysis {
    fn property(&mut self, key: &PropertyKey<'_>) {
        if let Some(key) = key.static_name()
            && let Some(name) = key.as_str()
        {
            self.names.insert(name.to_owned());
        }
    }

    fn exported_value(&mut self, expr: &Expression<'_>) {
        if let Some(spec) = required(expr) {
            self.forwards.push(spec.into());
        }
        if let Expression::ObjectExpression(object) = expr.get_inner_expression() {
            for prop in &object.properties {
                match prop {
                    ObjectPropertyKind::ObjectProperty(p) => self.property(&p.key),
                    ObjectPropertyKind::MethodProperty(p) => self.property(&p.key),
                    ObjectPropertyKind::SpreadProperty(p) => self.exported_value(&p.argument),
                }
            }
        }
    }
}
impl<'a> Visit<'a> for Analysis {
    fn visit_assignment_expression(&mut self, node: &AssignmentExpression<'a>) {
        if let Some(m) = node.left.as_member_expression()
            && let Some(prop) = m.static_property_name().and_then(|s| s.as_str())
        {
            if m.object().is_specific_id("module") && prop == "exports" {
                self.exported_value(&node.right);
            } else if is_exports(m.object()) {
                self.names.insert(prop.into());
            }
        }
        walk::walk_assignment_expression(self, node);
    }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(callee) = call.callee.as_member_expression()
            && callee.object().is_specific_id("Object")
            && let Some(arg) = call.arguments.first().and_then(Argument::as_expression)
            && is_exports(arg)
        {
            match callee.static_property_name().and_then(|s| s.as_str()) {
                Some("defineProperty") => {
                    if let Some(Argument::StringLiteral(name)) = call.arguments.get(1)
                        && let Some(key) = name.value.as_str()
                    {
                        self.names.insert(key.into());
                    }
                }
                Some("assign") => {
                    for expr in call
                        .arguments
                        .iter()
                        .skip(1)
                        .filter_map(Argument::as_expression)
                    {
                        self.exported_value(expr);
                    }
                }
                _ => (),
            }
        }
        walk::walk_call_expression(self, call);
    }
}

impl Packages {
    // type 只作用于最近的包边界，不能把上级项目的 type 带入 node_modules。
    fn scope(&mut self, file: &Path) -> Result<Option<bool>, String> {
        let mut visited = Vec::new();
        let mut result = None;
        for dir in file.ancestors().skip(1) {
            if dir.ends_with("node_modules") {
                break;
            }
            if let Some(kind) = self.scopes.get(dir) {
                result = *kind;
                break;
            }
            visited.push(dir.to_owned());
            let pkg = dir.join("package.json");
            if pkg.is_file() {
                let data =
                    fs::read_to_string(&pkg).map_err(|e| format!("{}: {e}", pkg.display()))?;
                let meta: serde_json::Value =
                    serde_json::from_str(data.trim_start_matches('\u{feff}'))
                        .map_err(|e| format!("{}: {e}", pkg.display()))?;
                result = match meta.get("type").and_then(|v| v.as_str()) {
                    Some("module") => Some(false),
                    Some("commonjs") => Some(true),
                    _ => None,
                };
                break;
            }
        }
        for dir in visited {
            self.scopes.insert(dir, result);
        }
        Ok(result)
    }

    fn analyze(&mut self, id: &str, src: &str) -> Result<Analysis, String> {
        if let Some(info) = self.analyses.get(id) {
            return Ok(info.clone());
        }
        let path = Path::new(id);
        let forced = if id.starts_with("gelato:vendor/") || id.ends_with(".cjs") {
            Some(true)
        } else if id.ends_with(".js") || path.extension().is_none() {
            self.scope(path)?
        } else if id.ends_with(".json") {
            return Ok(Analysis {
                commonjs: true,
                ..Default::default()
            });
        } else {
            Some(false)
        };
        let mut info = Analysis::default();
        let check_require =
            (id.ends_with(".js") || id.ends_with(".mjs")) && src.contains("require");
        if forced != Some(false) || check_require {
            let alloc = Allocator::default();
            let kind = match forced {
                Some(true) => SourceType::cjs(),
                Some(false) => SourceType::mjs(),
                None => SourceType::unambiguous(),
            };
            let parsed = Parser::new(&alloc, src, kind)
                .with_options(ParseOptions {
                    allow_return_outside_function: true,
                    ..Default::default()
                })
                .parse();
            let script = forced.is_none()
                && !parsed.module_record.has_module_syntax
                && !parsed.program.source_type.is_module();
            info.commonjs = forced == Some(true)
                || (script && path.components().any(|p| p.as_os_str() == "node_modules"));
            // 没有 type 的本地 .js 文件中，局部声明的 require 或 module 不是 CommonJS 全局变量。
            if !info.commonjs && (script || check_require) && parsed.diagnostics.is_empty() {
                let checked = SemanticBuilder::new().build(&parsed.program);
                let globals = checked.semantic.scoping().root_unresolved_references();
                info.commonjs = script
                    && ["module", "exports", "require", "__filename", "__dirname"]
                        .iter()
                        .any(|name| globals.contains_key(*name));
                info.needs_require = !info.commonjs && globals.contains_key("require");
            }
            if info.commonjs {
                info.visit_program(&parsed.program);
            }
        }
        self.analyses.insert(id.into(), info.clone());
        Ok(info)
    }

    fn gather(
        &mut self,
        configs: &mut Configs,
        id: &str,
        info: Analysis,
        seen: &mut HashSet<String>,
        names: &mut BTreeSet<String>,
    ) {
        if !seen.insert(id.into()) {
            return;
        }
        names.extend(info.names);
        for spec in info.forwards {
            // 可选依赖可能在未执行的分支中，解析失败留给真正的 require。
            let Ok(child) = self.resolve(configs, id, &spec, true) else {
                continue;
            };
            if seen.contains(&child) {
                continue;
            }
            let source = if let Some(text) = builtin_source(&child) {
                text.to_owned()
            } else if Path::new(&child).is_file() {
                let Ok(text) = fs::read_to_string(&child) else {
                    continue;
                };
                text
            } else {
                continue;
            };
            if let Ok(analysis) = self.analyze(&child, &source) {
                self.gather(configs, &child, analysis, seen, names);
            }
        }
    }

    pub fn facade(
        &mut self,
        configs: &mut Configs,
        id: &str,
        source: &str,
        require: bool,
    ) -> Result<String, String> {
        let info = self.analyze(id, source)?;
        if !info.commonjs {
            if !require && info.needs_require {
                return Ok(format!("{source}{REQUIRE_IMPORT}"));
            }
            return Ok(String::new());
        }
        if require {
            return Ok("cjs".into());
        }
        let mut names = BTreeSet::new();
        self.gather(configs, id, info, &mut HashSet::new(), &mut names);
        let mut code = String::from(
            "import { load } from 'gelato:commonjs';\nconst value = load(import.meta.url);\nexport { value as default, value as 'module.exports' };\n",
        );
        for (i, key) in names.iter().enumerate() {
            if matches!(key.as_str(), "default" | "module.exports" | "__esModule") {
                continue;
            }
            let literal = serde_json::to_string(key).unwrap();
            code.push_str(&format!(
                "const v{i}=value?.[{literal}];export {{v{i} as {literal}}};\n"
            ));
        }
        Ok(code)
    }
}
