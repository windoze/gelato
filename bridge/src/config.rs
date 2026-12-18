use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

// 编译所用选项也是缓存键的一部分。类型检查、工程输出等选项不影响运行时。
#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub jsx: Option<String>,
    pub jsx_factory: Option<String>,
    pub jsx_fragment_factory: Option<String>,
    pub jsx_import_source: Option<String>,
    pub target: Option<String>,
    pub experimental_decorators: bool,
    pub emit_decorator_metadata: bool,
    pub use_define_for_class_fields: Option<bool>,
    pub verbatim_module_syntax: bool,
    pub source_map: Option<bool>,
    pub inline_source_map: bool,
    pub inline_sources: bool,
    base_url: Option<PathBuf>,
    paths: BTreeMap<String, Vec<String>>,
    #[serde(skip)]
    paths_dir: PathBuf,
}

impl Config {
    // React 的生产包不提供可调用的 jsxDEV。自定义 JSX 运行时仍遵循显式的开发模式。
    pub fn jsx_development(&self) -> bool {
        self.jsx
            .as_deref()
            .is_some_and(|mode| mode.eq_ignore_ascii_case("react-jsxdev"))
            && (self.jsx_import_source.as_deref().unwrap_or("react") != "react"
                || std::env::var("NODE_ENV").is_ok_and(|value| value != "production"))
    }

    pub fn resolve(&self, name: &str) -> Option<PathBuf> {
        let exact = self.paths.get(name).map(|paths| (paths, ""));
        let best = exact.or_else(|| {
            self.paths
                .iter()
                .filter_map(|(pattern, paths)| {
                    let (prefix, suffix) = pattern.split_once('*')?;
                    let matched = name.strip_prefix(prefix)?.strip_suffix(suffix)?;
                    Some((prefix.len(), paths, matched))
                })
                .max_by_key(|item| item.0)
                .map(|(_, paths, matched)| (paths, matched))
        });
        if let Some((paths, matched)) = best {
            for target in paths {
                let base = self.base_url.as_deref().unwrap_or(&self.paths_dir);
                if let Some(found) = probe(&base.join(target.replacen('*', matched, 1))) {
                    return Some(found);
                }
            }
        }
        self.base_url
            .as_ref()
            .and_then(|base| probe(&base.join(name)))
    }
}

#[derive(Default)]
struct Options {
    fields: Map<String, Value>,
    paths_dir: PathBuf,
}

impl Options {
    fn merge(&mut self, source: Options) {
        if source.fields.contains_key("paths") {
            self.paths_dir = source.paths_dir;
        }
        self.fields.extend(source.fields);
    }

    fn read(path: &Path, stack: &mut Vec<PathBuf>) -> Result<Self, String> {
        crate::watch::report(path);
        let path = path
            .canonicalize()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        if stack.len() >= 32 || stack.contains(&path) {
            return Err(format!(
                "Circular or deeply nested tsconfig extends: {}",
                path.display()
            ));
        }
        stack.push(path.clone());
        let dir = path.parent().ok_or("Invalid config path")?;
        let context = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        let text = fs::read_to_string(&path).map_err(|e| context(&e))?;
        let mut root: Map<String, Value> =
            json5::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| context(&e))?;
        let bases = match root.remove("extends") {
            Some(Value::String(s)) => vec![s],
            Some(Value::Array(items)) => {
                serde_json::from_value(Value::Array(items)).map_err(|e| context(&e))?
            }
            None => vec![],
            _ => return Err(context(&"Expected a string or array in extends")),
        };
        let mut options = Self::default();
        for base in bases {
            let mut parent = dir.join(&base);
            if parent.is_dir() {
                parent.push("tsconfig.json");
            } else if !parent.is_file() && !base.ends_with(".json") {
                parent = dir.join(format!("{base}.json"));
            }
            options.merge(Self::read(&parent, stack)?);
        }
        let mut fields = match root.remove("compilerOptions") {
            None => Map::new(),
            Some(Value::Object(fields)) => fields,
            _ => return Err(context(&"Expected compilerOptions to be an object")),
        };
        if let Some(Value::String(base)) = fields.get_mut("baseUrl") {
            *base = dir.join(&*base).to_string_lossy().into_owned();
        }
        options.merge(Options {
            fields,
            paths_dir: dir.to_owned(),
        });
        stack.pop();
        Ok(options)
    }

    fn load(path: &Path) -> Result<Arc<Config>, String> {
        let options = Self::read(path, &mut vec![])?;
        let mut cfg: Config = serde_json::from_value(Value::Object(options.fields))
            .map_err(|e| format!("{}: invalid compilerOptions: {e}", path.display()))?;
        cfg.paths_dir = options.paths_dir;
        if cfg.paths.iter().any(|(k, v)| {
            k.matches('*').count() > 1 || v.iter().any(|p| p.matches('*').count() > 1)
        }) {
            return Err(format!(
                "{}: paths patterns allow at most one '*'",
                path.display()
            ));
        }
        Ok(Arc::new(cfg))
    }
}

#[derive(Default)]
pub struct Configs {
    explicit: Option<Arc<Config>>,
    dirs: HashMap<PathBuf, Arc<Config>>,
}

impl Configs {
    pub fn new(path: &str) -> Result<Self, String> {
        let explicit = if path.is_empty() {
            None
        } else {
            Some(Options::load(Path::new(path))?)
        };
        Ok(Self {
            explicit,
            ..Self::default()
        })
    }

    pub fn for_module(&mut self, file: &Path) -> Result<Arc<Config>, String> {
        if let Some(config) = &self.explicit {
            return Ok(config.clone());
        }
        let mut visited = Vec::new();
        let mut result = Arc::new(Config::default());
        for dir in file.ancestors().skip(1) {
            if dir.ends_with("node_modules") {
                break;
            }
            if let Some(cached) = self.dirs.get(dir) {
                result = cached.clone();
                break;
            }
            visited.push(dir.to_owned());
            let path = dir.join("tsconfig.json");
            match fs::metadata(&path) {
                Ok(_) => {
                    result = Options::load(&path)?;
                    break;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(format!("{}: {e}", path.display())),
            }
        }
        for dir in visited {
            self.dirs.insert(dir, result.clone());
        }
        Ok(result)
    }
}

// 保留显式存在的 JS 文件。对 tsc 风格的相对 .js 导入再查找对应的 TS 文件。
pub(crate) fn probe(path: &Path) -> Option<PathBuf> {
    if path.is_file() {
        return Some(path.to_owned());
    }
    let extensions: &[&str] = match path.extension().and_then(|s| s.to_str()) {
        Some("js") => &["ts", "tsx", "jsx"],
        Some("mjs") => &["mts"],
        Some("jsx") => &["tsx"],
        None => &["ts", "tsx", "mts", "js", "jsx", "mjs", "cjs", "json"],
        _ => &[],
    };
    for ext in extensions {
        let candidate = path.with_extension(ext);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if path.is_dir() && !path.join("package.json").is_file() {
        for ext in ["ts", "tsx", "mts", "js", "jsx", "mjs", "cjs", "json"] {
            let candidate = path.join("index").with_extension(ext);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}
