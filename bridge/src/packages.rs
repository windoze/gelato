use crate::commonjs::Analysis;
use crate::config::{self, Configs};
use crate::node;
use oxc_resolver::{ResolveError, ResolveOptions, Resolver};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub const HELPER_MODULE: &str = "gelato:oxc/";
const VENDOR: &str = "gelato:vendor/";

pub fn builtin_source(id: &str) -> Option<&'static str> {
    if let Some(name) = id.strip_prefix(node::PREFIX) {
        return node::source(name);
    }
    Some(match id.strip_prefix(VENDOR)? {
        "react" => include_str!("../vendor/react/react.production.js"),
        "react/jsx-runtime" => include_str!("../vendor/react/react-jsx-runtime.production.js"),
        // React 的生产版 jsx-dev-runtime 不导出可调用的 jsxDEV。
        "react/jsx-dev-runtime" => {
            "const runtime=require('react/jsx-runtime');exports.Fragment=runtime.Fragment;exports.jsxDEV=runtime.jsx;"
        }
        "react-dom" => include_str!("../vendor/react/react-dom.production.js"),
        "react-dom/server" => include_str!("react-server.cjs"),
        "react-dom/edge" => include_str!("../vendor/react/react-dom-server.edge.production.js"),
        "react-dom/legacy" => {
            include_str!("../vendor/react/react-dom-server-legacy.browser.production.js")
        }
        _ => return None,
    })
}

fn embedded(name: &str) -> Option<String> {
    let id = match name {
        "react"
        | "react/jsx-runtime"
        | "react/jsx-dev-runtime"
        | "react-dom"
        | "react-dom/server" => name,
        "react-dom/server.edge" => "react-dom/server",
        _ => return None,
    };
    Some(format!("{VENDOR}{id}"))
}

fn options(require: bool, web: bool) -> ResolveOptions {
    let mode = if require { "require" } else { "import" };
    let conditions = if web {
        vec!["gelato", "workerd", "edge-light", mode]
    } else {
        vec!["gelato", "node", mode]
    };
    let fields = if require {
        vec!["main"]
    } else {
        vec!["module", "main"]
    };
    ResolveOptions {
        condition_names: conditions.into_iter().map(String::from).collect(),
        main_fields: fields.into_iter().map(String::from).collect(),
        extensions: [
            ".js", ".json", ".cjs", ".mjs", ".ts", ".tsx", ".mts", ".jsx",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        node_path: false,
        ..Default::default()
    }
}

pub struct Packages {
    imports: Resolver,
    requires: Resolver,
    web_imports: Resolver,
    web_requires: Resolver,
    pub analyses: HashMap<String, Analysis>,
    pub scopes: HashMap<PathBuf, Option<bool>>,
}

impl Packages {
    pub fn new() -> Self {
        let imports = Resolver::new(options(false, false));
        Self {
            requires: imports.clone_with_options(options(true, false)),
            web_imports: imports.clone_with_options(options(false, true)),
            web_requires: imports.clone_with_options(options(true, true)),
            imports,
            analyses: HashMap::new(),
            scopes: HashMap::new(),
        }
    }

    pub fn resolve(
        &self,
        configs: &mut Configs,
        referrer: &str,
        name: &str,
        require: bool,
    ) -> Result<String, String> {
        match name {
            "gelato:node-internal" => return Ok(name.into()),
            "gelato:jsx" | "gelato:jsx/jsx-runtime" | "gelato:jsx/jsx-dev-runtime" => {
                return Ok("gelato:jsx".into());
            }
            "gelato:commonjs" | "node:module" | "module" => return Ok("gelato:commonjs".into()),
            "gelato:process" | "node:process" | "process" => return Ok("gelato:process".into()),
            "gelato:url" | "node:url" | "url" => return Ok("gelato:url".into()),
            "gelato:path" | "node:path" | "path" => return Ok("gelato:path".into()),
            _ => {}
        }
        // require.resolve 返回的内嵌模块规范名称可以直接再次加载。
        if let Some(key) = name.strip_prefix(VENDOR)
            && let Some(id) = embedded(key)
        {
            return Ok(id);
        }
        if let Some(helper) = name
            .strip_prefix("@oxc-project/runtime/helpers/")
            .or_else(|| {
                if referrer.starts_with(HELPER_MODULE) {
                    name.strip_prefix("./")
                } else {
                    None
                }
            })
        {
            let key = helper.strip_suffix(".js").unwrap_or(helper);
            if !key.is_empty() && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
                return Ok(format!("{HELPER_MODULE}{key}"));
            }
            return Err(format!("Invalid Oxc helper: {name}"));
        }
        let builtin = name
            .strip_prefix("node:")
            .or_else(|| name.strip_prefix(node::PREFIX))
            .unwrap_or(name);
        if node::source(builtin).is_some() {
            return Ok(format!("{}{builtin}", node::PREFIX));
        }
        if name.starts_with("node:") {
            return Err(format!("Unsupported Node built-in: {name}"));
        }
        if referrer.starts_with(VENDOR) {
            return match name {
                "./edge" => Ok(format!("{VENDOR}react-dom/edge")),
                "./legacy" => Ok(format!("{VENDOR}react-dom/legacy")),
                _ => embedded(name).ok_or_else(|| format!("Unknown bundled dependency {name}")),
            };
        }

        let spec = Path::new(name);
        let base = Path::new(referrer);
        let entry = referrer.is_empty();
        let dir = if entry {
            std::env::current_dir().map_err(|e| e.to_string())?
        } else {
            base.parent()
                .ok_or("Missing module directory")?
                .to_path_buf()
        };
        let relative =
            name.starts_with("./") || name.starts_with("../") || matches!(name, "." | "..");
        let direct = entry || relative || spec.is_absolute();
        let candidate = dir.join(spec);
        if direct {
            crate::watch::report(&candidate);
        }
        // 本地源码仍支持 .js → .ts 替换。包的 exports 边界由 Resolver 检查。
        let file = if direct {
            if !entry
                && (require || base.components().any(|p| p.as_os_str() == "node_modules"))
                && !candidate.is_file()
            {
                None
            } else {
                config::probe(&candidate)
            }
        } else if name.starts_with('#')
            || base.components().any(|p| p.as_os_str() == "node_modules")
        {
            None
        } else {
            configs.for_module(base)?.resolve(name)
        };
        let path = if let Some(file) = file {
            file
        } else {
            let resolver = match (require, name == "react-dom/server") {
                (true, true) => &self.web_requires,
                (false, true) => &self.web_imports,
                (true, false) => &self.requires,
                (false, false) => &self.imports,
            };
            let request = if entry {
                candidate.to_str().ok_or("Invalid entry path")?
            } else {
                name
            };
            match resolver.resolve(&dir, request) {
                Ok(found) => found.into_path_buf(),
                Err(e @ ResolveError::NotFound(_)) => {
                    if !direct
                        && let Some(bundled) = embedded(name)
                        && !dir.ancestors().any(|d| {
                            d.join("node_modules")
                                .join(name.split('/').next().unwrap())
                                .exists()
                        })
                    {
                        return Ok(bundled);
                    }
                    if relative {
                        config::probe(&candidate).ok_or_else(|| e.to_string())?
                    } else {
                        return Err(e.to_string());
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        };
        let path = path
            .into_os_string()
            .into_string()
            .map_err(|_| "Non-UTF-8 module path".to_owned())?;
        crate::watch::report(Path::new(&path));
        if path.ends_with(".d.ts") || path.ends_with(".d.mts") {
            return Err(format!("Cannot execute declaration file {path}"));
        }
        if path.ends_with(".node") {
            return Err(format!("Native Node addons are not supported: {path}"));
        }
        Ok(path)
    }
}
