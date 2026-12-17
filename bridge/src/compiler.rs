use crate::{cache::Artifact, config::Config};
use oxc::{
    allocator::Allocator,
    codegen::{Codegen, CodegenOptions},
    diagnostics::Diagnostics,
    parser::Parser,
    semantic::SemanticBuilder,
    span::SourceType,
    transformer::{JsxOptions, JsxRuntime, TransformOptions, Transformer},
};
use std::path::Path;

fn check(diags: &Diagnostics, path: &Path, src: &str) -> Result<(), String> {
    if let Some(error) = diags.errors().next() {
        let offset = error.labels.first().map_or(0, |s| s.offset() as usize);
        let before = src.get(..offset).unwrap_or_default();
        let line = before.bytes().filter(|c| *c == b'\n').count() + 1;
        let column = before
            .rsplit('\n')
            .next()
            .unwrap_or_default()
            .encode_utf16()
            .count()
            + 1;
        return Err(format!(
            "{}:{line}:{column}: {}",
            path.display(),
            error.clone().render_with_source_code(src)
        ));
    }
    Ok(())
}

fn options(cfg: &Config, path: &Path) -> Result<TransformOptions, String> {
    let target = cfg
        .target
        .as_deref()
        .unwrap_or("esnext")
        .to_ascii_lowercase();
    let mut opts = match target.as_str() {
        "esnext" => TransformOptions::default(),
        "es6" => TransformOptions::from_target("es2015")?,
        other => TransformOptions::from_target(other)
            .map_err(|e| format!("{}: invalid tsconfig target {other}: {e}", path.display()))?,
    };
    opts.cwd = path.parent().unwrap_or(Path::new("")).to_owned();
    opts.typescript.only_remove_type_imports = cfg.verbatim_module_syntax;
    opts.decorator.legacy = cfg.experimental_decorators;
    opts.decorator.emit_decorator_metadata = cfg.emit_decorator_metadata;
    if cfg.use_define_for_class_fields == Some(false) {
        opts.assumptions.set_public_class_fields = true;
        opts.typescript.remove_class_fields_without_initializer = true;
    }
    let default_mode = if cfg.jsx_factory.is_some() || cfg.jsx_fragment_factory.is_some() {
        "react"
    } else {
        "react-jsx"
    };
    let mode = cfg
        .jsx
        .as_deref()
        .unwrap_or(default_mode)
        .to_ascii_lowercase();
    let mut jsx = JsxOptions::enable();
    match mode.as_str() {
        "react" => {
            jsx.runtime = JsxRuntime::Classic;
            jsx.pragma = cfg.jsx_factory.clone();
            jsx.pragma_frag = cfg.jsx_fragment_factory.clone();
            if let Some(name) = &cfg.jsx_factory {
                opts.typescript.jsx_pragma = name.clone().into();
            }
            if let Some(name) = &cfg.jsx_fragment_factory {
                opts.typescript.jsx_pragma_frag = name.clone().into();
            }
        }
        "react-jsx" | "react-jsxdev" | "preserve" | "react-native" => {
            jsx.runtime = JsxRuntime::Automatic;
            jsx.development = cfg.jsx_development();
            jsx.import_source = Some(
                cfg.jsx_import_source
                    .clone()
                    .unwrap_or_else(|| "react".to_owned()),
            );
        }
        _ => {
            return Err(format!(
                "{}: invalid tsconfig jsx mode '{mode}'",
                path.display()
            ));
        }
    }
    opts.jsx = jsx;
    Ok(opts)
}

pub fn compile(path: &Path, url: &str, src: &str, cfg: &Config) -> Result<Artifact, String> {
    let arena = Allocator::default();
    let kind = SourceType::from_path(path)
        .map_err(|e| e.to_string())?
        .with_module(true);
    let mut parsed = Parser::new(&arena, src, kind).parse();
    check(&parsed.diagnostics, path, src)?;
    let checked = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .with_enum_eval(true)
        .build(&parsed.program);
    check(&checked.diagnostics, path, src)?;
    let needs_require = checked
        .semantic
        .scoping()
        .root_unresolved_references()
        .contains_key("require");
    let opts = options(cfg, path)?;
    let result = Transformer::new(&arena, path, &opts)
        .build_with_scoping(checked.semantic.into_scoping(), &mut parsed.program);
    check(&result.diagnostics, path, src)?;
    let maps = cfg.source_map.unwrap_or(true) || cfg.inline_source_map;
    let output = Codegen::new()
        .with_options(CodegenOptions {
            source_map_path: maps.then(|| path.to_owned()),
            ..Default::default()
        })
        .build(&parsed.program);
    let mut code = output.code;
    if needs_require {
        code.push_str(crate::commonjs::REQUIRE_IMPORT);
    }
    let map = output.map.map(|mut map| {
        map.set_sources([Some(url)]);
        if !cfg.inline_sources {
            map.set_source_contents(vec![None]);
        }
        if cfg.inline_source_map {
            code.push_str("\n//# sourceMappingURL=");
            code.push_str(&map.to_data_url());
            code.push('\n');
        }
        map.to_json_string()
    });
    Ok(Artifact { code, map })
}
