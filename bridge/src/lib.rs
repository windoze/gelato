//! 每个 Gelato 运行时拥有一个 Engine，调用方串行借用，Rust 不保留 Scoop 的指针。
mod cache;
mod commonjs;
mod compiler;
mod config;
mod node;
mod packages;
mod pm;
mod watch;

// The Windows target keeps its JS-only runtime until it has a PE addon loader.
#[cfg(windows)]
mod windows_addons {
    #[unsafe(no_mangle)]
    pub extern "C" fn gelato_addons_install() -> i32 {
        -1
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn gelato_addons_active() -> i32 {
        0
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn gelato_addons_pending() -> i32 {
        0
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn gelato_addons_close() {}
}

use cache::{Artifact, Cache};
use config::Configs;
use oxc_sourcemap::{SourceMap, Token};
use packages::{HELPER_MODULE, Packages};
use std::{
    collections::HashMap,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    slice, str,
    sync::LazyLock,
};

struct Mapping {
    json: String,
    tokens: Box<[Token]>,
}
impl Mapping {
    fn parse(json: String) -> Result<Self, String> {
        let tokens = SourceMap::from_json_string(&json)
            .map_err(|e| e.to_string())?
            .into_parts()
            .tokens;
        Ok(Self { json, tokens })
    }

    // V8 的行列从 1 开始，Source Map 的行列从 0 开始，列以 UTF-16 计数。
    fn original(&self, line: i32, column: i32) -> Option<Position> {
        if line <= 0 || column <= 0 {
            return None;
        }
        let at = ((line - 1) as u32, (column - 1) as u32);
        let index = self
            .tokens
            .partition_point(|t| (t.get_dst_line(), t.get_dst_col()) <= at);
        let t = self.tokens.get(index.checked_sub(1)?)?;
        if t.get_dst_line() != at.0 || t.get_source_id().is_none() {
            return None;
        }
        Some(Position {
            line: t.get_src_line() as i32 + 1,
            column: t.get_src_col() as i32 + 1,
        })
    }
}

pub struct Engine {
    packages: Packages,
    configs: Configs,
    cache: Cache,
    maps: HashMap<String, Mapping>,
}
impl Engine {
    fn transform(&mut self, path: &Path, url: &str, src: &str) -> Result<String, String> {
        let cfg = self.configs.for_module(path)?;
        let location = self.cache.path(url, src, &cfg);
        if let Some(artifact) = location.as_deref().and_then(Cache::read)
            && let Ok(code) = self.register(url, artifact)
        {
            self.cache.log("hit", url);
            return Ok(code);
        }
        self.cache
            .log(if location.is_some() { "miss" } else { "off" }, url);
        let artifact = compiler::compile(path, url, src, &cfg)?;
        if let Some(path) = location
            && Cache::write(&path, &artifact).is_err()
        {
            self.cache.log("write skipped", url);
        }
        self.register(url, artifact)
    }

    fn register(&mut self, url: &str, artifact: Artifact) -> Result<String, String> {
        if let Some(json) = artifact.map {
            self.maps.insert(url.to_owned(), Mapping::parse(json)?);
        }
        Ok(artifact.code)
    }
}

#[repr(C)]
pub struct Input {
    data: *const u8,
    len: usize,
}
impl Input {
    fn text(&self) -> Result<&str, String> {
        if self.len == 0 {
            return Ok("");
        }
        if self.data.is_null() || self.len > isize::MAX as usize {
            return Err("Invalid Oxc input".into());
        }
        let bytes = unsafe { slice::from_raw_parts(self.data, self.len) };
        str::from_utf8(bytes).map_err(|e| e.to_string())
    }
}

#[repr(C)]
pub struct Output {
    data: *mut u8,
    len: usize,
    failed: i32,
}
#[repr(C)]
pub struct Position {
    line: i32,
    column: i32,
}

fn reply(operation: impl FnOnce() -> Result<String, String>) -> Output {
    let result = catch_unwind(AssertUnwindSafe(operation))
        .unwrap_or_else(|_| Err("Oxc internal error".into()));
    let failed = result.is_err() as i32;
    let bytes = result.unwrap_or_else(|e| e).into_bytes().into_boxed_slice();
    let len = bytes.len();
    Output {
        data: Box::into_raw(bytes).cast(),
        len,
        failed,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn gelato_oxc_open(disabled: bool) -> *mut Engine {
    Box::into_raw(Box::new(Engine {
        configs: Configs::default(),
        packages: Packages::new(),
        cache: Cache::new(disabled),
        maps: HashMap::new(),
    }))
}

/// # Safety
/// engine 必须为 open 的唯一有效返回值，调用后不再使用。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_close(engine: *mut Engine) {
    unsafe { drop(Box::from_raw(engine)) }
}

/// # Safety
/// out 必须由本库返回且仅释放一次。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_free(out: Output) {
    unsafe {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
            out.data, out.len,
        )))
    }
}

/// # Safety
/// engine 必须独占，所有 Input 指向本次调用期间有效的 UTF-8 缓冲区。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_configure(engine: &mut Engine, path: Input) -> Output {
    reply(|| {
        engine.configs = Configs::new(path.text()?)?;
        Ok(String::new())
    })
}

/// # Safety
/// engine 必须独占，所有 Input 仅在本次调用中借用。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_resolve(
    engine: &mut Engine,
    base: Input,
    name: Input,
    require: bool,
) -> Output {
    reply(|| {
        engine
            .packages
            .resolve(&mut engine.configs, base.text()?, name.text()?, require)
    })
}

/// # Safety
/// engine 和所有输入只在本次调用中借用。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_facade(
    engine: &mut Engine,
    path: Input,
    source: Input,
    require: bool,
) -> Output {
    reply(|| {
        engine
            .packages
            .facade(&mut engine.configs, path.text()?, source.text()?, require)
    })
}

/// # Safety
/// url 在调用期间有效。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_builtin(url: Input) -> Output {
    reply(|| {
        packages::builtin_source(url.text()?)
            .map(str::to_owned)
            .ok_or_else(|| "Unknown builtin module".into())
    })
}

/// # Safety
/// engine 必须独占，所有 Input 仅在本次调用中借用。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_transform(
    engine: &mut Engine,
    path: Input,
    url: Input,
    src: Input,
) -> Output {
    reply(|| engine.transform(Path::new(path.text()?), url.text()?, src.text()?))
}

/// # Safety
/// url 在整个调用期间有效。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_helper(url: Input) -> Output {
    static HELPERS: LazyLock<HashMap<&'static str, String>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../vendor/oxc-runtime/helpers.json"))
            .expect("vendored Oxc helpers")
    });
    reply(|| {
        let spec = url.text()?;
        spec.strip_prefix(HELPER_MODULE)
            .and_then(|key| HELPERS.get(key))
            .cloned()
            .ok_or_else(|| format!("Unknown Oxc helper: {spec}"))
    })
}

/// # Safety
/// engine 和 url 在整个调用期间有效。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_map(engine: &Engine, url: Input) -> Output {
    reply(|| {
        Ok(engine
            .maps
            .get(url.text()?)
            .map_or_else(String::new, |m| m.json.clone()))
    })
}

/// # Safety
/// engine 和 url 在整个调用期间有效。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_oxc_position(
    engine: &Engine,
    url: Input,
    line: i32,
    column: i32,
) -> Position {
    url.text()
        .ok()
        .and_then(|u| engine.maps.get(u))
        .and_then(|m| m.original(line, column))
        .unwrap_or(Position { line, column })
}

/// # Safety
/// 输入为本次调用内有效的 UTF-8 参数，以 NUL 分隔。输出由 gelato_oxc_free 释放。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_pm_command(args: Input) -> Output {
    let mut status = 1;
    let mut result = reply(|| {
        let (code, text) = pm::command(args.text()?);
        status = code;
        Ok(text)
    });
    result.failed = status;
    result
}

/// # Safety
/// 两个输入仅在本次调用中借用。调用方通过 gelato_oxc_free 释放结果。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gelato_node_call(op: Input, data: Input) -> Output {
    reply(|| node::invoke(op.text()?, data.text()?))
}
