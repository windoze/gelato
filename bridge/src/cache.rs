use crate::config::Config;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::LazyLock,
};

#[derive(Serialize, Deserialize)]
pub struct Artifact {
    pub code: String,
    pub map: Option<String>,
}

pub struct Cache {
    root: Option<PathBuf>,
    debug: bool,
}

pub(crate) fn default_root() -> Option<PathBuf> {
    if let Some(path) = env::var_os("GELATO_CACHE_DIR") {
        return Some(path.into());
    }
    if cfg!(windows) {
        return env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Gelato/Cache"));
    }
    if let Some(dir) = env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return Some(dir.join("gelato"));
    }
    let home = PathBuf::from(env::var_os("HOME")?);
    Some(home.join(if cfg!(target_os = "macos") {
        "Library/Caches/gelato"
    } else {
        ".cache/gelato"
    }))
}

impl Cache {
    pub fn new(disabled: bool) -> Self {
        let root = if disabled || env::var("GELATO_NO_CACHE").as_deref() == Ok("1") {
            None
        } else {
            default_root()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| p.join("transpile-v1"))
        };
        Self {
            root,
            debug: env::var("GELATO_CACHE_DEBUG").as_deref() == Ok("1"),
        }
    }

    pub fn path(&self, url: &str, source: &str, options: &Config) -> Option<PathBuf> {
        let root = self.root.as_ref()?;
        // 桥接代码或依赖锁定版本变化时，旧产物自动失效。
        static BASE: LazyLock<Sha256> = LazyLock::new(|| {
            let mut hash = Sha256::new();
            hash.update(include_bytes!("../Cargo.lock"));
            hash.update(include_bytes!("lib.rs"));
            hash.update(include_bytes!("compiler.rs"));
            hash.update(include_bytes!("commonjs.rs"));
            hash.update(include_bytes!("config.rs"));
            hash.update(include_bytes!("cache.rs"));
            hash
        });
        let mut hash = BASE.clone();
        hash.update(url.as_bytes());
        hash.update([0]);
        hash.update(serde_json::to_vec(options).ok()?);
        hash.update([u8::from(options.jsx_development())]);
        hash.update([0]);
        hash.update(source.as_bytes());
        use std::fmt::Write as _;
        let mut key = String::with_capacity(64);
        for byte in hash.finalize() {
            write!(key, "{byte:02x}").unwrap();
        }
        Some(root.join(&key[..2]).join(format!("{key}.cache")))
    }

    pub fn log(&self, action: &str, url: &str) {
        if self.debug {
            eprintln!("gelato: cache {action} {url}");
        }
    }

    pub fn read(path: &Path) -> Option<Artifact> {
        let data = fs::read(path).ok()?;
        let (checksum, payload) = data.split_at_checked(32)?;
        let hash = Sha256::new()
            .chain_update(path.file_name()?.as_encoded_bytes())
            .chain_update(payload)
            .finalize();
        if &hash[..] != checksum {
            return None;
        }
        serde_json::from_slice(payload).ok()
    }

    pub fn write(path: &Path, result: &Artifact) -> std::io::Result<()> {
        let dir = path.parent().unwrap();
        fs::create_dir_all(dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        let payload = serde_json::to_vec(result)?;
        let checksum = Sha256::new()
            .chain_update(path.file_name().unwrap().as_encoded_bytes())
            .chain_update(&payload)
            .finalize();
        temp.write_all(&checksum)?;
        temp.write_all(&payload)?;
        temp.persist(path)?;
        Ok(())
    }
}
