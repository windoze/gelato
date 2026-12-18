//! Node 兼容层的本机操作。JS 包装器负责参数重载和 Buffer / Error 对象。
use anyhow::{Context, Result, bail, ensure};
use base64::prelude::{BASE64_STANDARD as B64, Engine};
use ring::{digest, hmac};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, IsTerminal, Read, Write},
    path::Path,
    process::{self, Command, Stdio},
    sync::LazyLock,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

mod child;
mod compression;
mod head;
#[cfg(unix)]
mod ipc;
mod jobs;
mod network;
#[cfg(unix)]
mod unix;
pub(crate) mod watch;
mod web_url;
mod worker;

static START: LazyLock<Instant> = LazyLock::new(Instant::now);
pub const PREFIX: &str = "gelato:node/";
macro_rules! builtin_modules {
    ($($name:literal => $source:literal),+ $(,)?) => {
        pub fn source(name:&str)->Option<&'static str>{
            match name {
                $($name=>Some(include_str!(concat!("../../js/node/",$source,".js"))),)+
                _=>None
            }
        }
        const MODULES:&[&str]=&["module","process","path","path/posix","url",$($name),+];
    }
}
builtin_modules! {
    "inspector"=>"inspector","inspector/promises"=>"inspector-promises","stream/web"=>"stream-web",
    "console"=>"console","vm"=>"vm","tty"=>"tty","async_hooks"=>"async-hooks","zlib"=>"zlib","readline"=>"readline","dns"=>"dns","constants"=>"constants","diagnostics_channel"=>"diagnostics-channel",
    "worker_threads"=>"worker-threads","v8"=>"v8","net"=>"net","tls"=>"tls","assert"=>"assert","assert/strict"=>"strict","buffer"=>"buffer","events"=>"events",
    "fs"=>"fs","fs/promises"=>"fs-promises","os"=>"os","util"=>"util","util/types"=>"types",
    "crypto"=>"crypto","timers"=>"timers","timers/promises"=>"timers-promises","querystring"=>"querystring",
    "string_decoder"=>"string-decoder","child_process"=>"child-process","stream"=>"stream",
    "stream/promises"=>"stream-promises","http"=>"http","http2"=>"http2","https"=>"https","perf_hooks"=>"perf-hooks",
}

fn system() -> Value {
    let vars: BTreeMap<_, _> = env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let mut info = json!({
        "worker":worker::options(),"env":vars,"pid":process::id(),"execPath":env::current_exe().ok().and_then(|p|p.canonicalize().ok()),
        "arch":match env::consts::ARCH{"aarch64"=>"arm64","x86_64"=>"x64","x86"=>"ia32",x=>x},
        "endianness":if cfg!(target_endian="little"){"LE"}else{"BE"},
        "tmp":env::temp_dir(),"home":env::home_dir(),"cpus":std::thread::available_parallelism().map_or(1,usize::from),
        "tty":[io::stdin().is_terminal(),io::stdout().is_terminal(),io::stderr().is_terminal()],
        "modules":MODULES
    });
    #[cfg(unix)]
    unsafe {
        // uname 成功时内核填好各个以 NUL 终止的字段。
        let mut data = std::mem::MaybeUninit::<libc::utsname>::uninit();
        if libc::uname(data.as_mut_ptr()) == 0 {
            let data = data.assume_init();
            for (key, field) in [
                ("type", &data.sysname[..]),
                ("hostname", &data.nodename[..]),
                ("release", &data.release[..]),
                ("machine", &data.machine[..]),
                ("version", &data.version[..]),
            ] {
                info[key] = json!(std::ffi::CStr::from_ptr(field.as_ptr()).to_string_lossy());
            }
        }
        info["signals"] = json!({"SIGHUP":libc::SIGHUP,"SIGINT":libc::SIGINT,"SIGQUIT":libc::SIGQUIT,
            "SIGTERM":libc::SIGTERM,"SIGKILL":libc::SIGKILL,"SIGABRT":libc::SIGABRT,
            "SIGUSR1":libc::SIGUSR1,"SIGUSR2":libc::SIGUSR2,"SIGWINCH":libc::SIGWINCH,
            "SIGPIPE":libc::SIGPIPE,"SIGSTOP":libc::SIGSTOP,"SIGCONT":libc::SIGCONT});
        let pages = libc::sysconf(libc::_SC_PHYS_PAGES);
        let size = libc::sysconf(libc::_SC_PAGESIZE);
        if pages > 0 && size > 0 {
            info["totalmem"] = json!(pages as u64 * size as u64);
        }
        info["ppid"] = json!(libc::getppid());
        info["uid"] = json!(libc::getuid());
        info["gid"] = json!(libc::getgid());
    }
    info
}

fn millis(t: io::Result<SystemTime>) -> f64 {
    t.ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0., |d| d.as_secs_f64() * 1000.)
}

fn stat(meta: fs::Metadata) -> Value {
    let mut v = json!({"size":meta.len(),"file":meta.is_file(),"directory":meta.is_dir(),"link":meta.is_symlink(),
        "mtimeMs":millis(meta.modified()),"atimeMs":millis(meta.accessed()),"birthtimeMs":millis(meta.created())});
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        v["mode"] = json!(meta.mode());
        v["uid"] = json!(meta.uid());
        v["gid"] = json!(meta.gid());
        v["nlink"] = json!(meta.nlink());
        v["dev"] = json!(meta.dev());
        v["ino"] = json!(meta.ino());
        v["blksize"] = json!(meta.blksize());
        v["blocks"] = json!(meta.blocks());
        v["ctimeMs"] = json!(meta.ctime() as f64 * 1000. + meta.ctime_nsec() as f64 / 1e6);
    }
    v
}

fn spawn(a: &Value) -> Result<Value> {
    let mut cmd = Command::new(a[0].as_str().context("Missing executable")?);
    cmd.args(serde_json::from_value::<Vec<String>>(a[1].clone())?);
    if let Some(cwd) = a[2]["cwd"].as_str() {
        cmd.current_dir(cwd);
    }
    if let Some(vars) = a[2]["env"].as_object() {
        cmd.env_clear();
        for (k, v) in vars {
            if let Some(s) = v.as_str() {
                cmd.env(k, s);
            }
        }
    }
    match a[2]["stdio"].as_str() {
        Some("inherit") => {
            cmd.stdin(Stdio::inherit())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit());
        }
        Some("ignore") => {
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        }
        _ => {
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
        }
    };
    if let Some(input) = a[2]["input"].as_str() {
        let mut file = tempfile::tempfile()?;
        file.write_all(&B64.decode(input)?)?;
        std::io::Seek::rewind(&mut file)?;
        cmd.stdin(file);
    }
    let child = cmd.spawn()?;
    let pid = child.id();
    let result = child.wait_with_output()?;
    Ok(
        json!({"pid":pid,"status":result.status.code(),"stdout":B64.encode(result.stdout),"stderr":B64.encode(result.stderr)}),
    )
}

// 流读取不阻塞事件循环。null 表示暂时不可读，空字符串代表 EOF。
// poll 只观察可读状态，保持父进程共享的文件描述符标志不变。
fn stdin_chunk() -> Result<Value> {
    #[cfg(unix)]
    {
        let mut fd = libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: fd 在整个调用期间有效，poll 仅能访问一个 pollfd。
        match unsafe { libc::poll(&mut fd, 1, 0) } {
            0 => return Ok(Value::Null),
            -1 => {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    return Ok(Value::Null);
                }
                return Err(e.into());
            }
            _ => (),
        }
    }
    let mut data = vec![0; 64 * 1024];
    match io::stdin().lock().read(&mut data) {
        Ok(n) => Ok(Value::String(B64.encode(&data[..n]))),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            Ok(Value::Null)
        }
        Err(e) => Err(e.into()),
    }
}

fn dispatch(op: &str, a: &Value) -> Result<Value> {
    let s = |n: usize| a[n].as_str().context("Expected a string");
    let path = || s(0).map(Path::new);
    match op {
        "httpHead" => return head::parse(s(0)?, a[1] == true),
        "timingSafeEqual" => {
            use subtle::ConstantTimeEq;
            let a = B64.decode(s(0)?)?;
            let b = B64.decode(s(1)?)?;
            ensure!(a.len() == b.len(), "Mismatched buffer lengths");
            return Ok(json!(bool::from(a.ct_eq(&b))));
        }
        "url" => return web_url::parse(a),
        "urlParams" => return Ok(web_url::params(s(0)?)),
        "lookup" => {
            use std::net::ToSocketAddrs;
            let rows = (s(0)?, 0)
                .to_socket_addrs()?
                .map(|a| json!({"address":a.ip().to_string(),"family":if a.is_ipv4(){4}else{6}}))
                .collect::<Vec<_>>();
            return Ok(Value::Array(rows));
        }
        "codecOpen" => return compression::open(s(0)?, a[1].as_i64().unwrap_or(-1)),
        "codecUpdate" => return compression::update(a),
        "gzip" | "gunzip" | "deflate" | "inflate" => {
            use flate2::{Compression, read::*};
            let src = B64.decode(s(0)?)?;
            let mut out = Vec::new();
            match op {
                "gzip" => GzEncoder::new(&src[..], Compression::default()).read_to_end(&mut out)?,
                "gunzip" => MultiGzDecoder::new(&src[..]).read_to_end(&mut out)?,
                "deflate" => {
                    ZlibEncoder::new(&src[..], Compression::default()).read_to_end(&mut out)?
                }
                _ => ZlibDecoder::new(&src[..]).read_to_end(&mut out)?,
            };
            return Ok(json!(B64.encode(out)));
        }
        #[cfg(unix)]
        "rawMode" if worker::options().is_null() => unix::raw_mode(a[0] == true)?,
        #[cfg(unix)]
        "window" => return Ok(unix::window(a[0].as_i64().unwrap_or(1) as i32)),
        #[cfg(unix)]
        "statfs" => return unix::statfs(s(0)?),
        #[cfg(unix)]
        "kill" => {
            let pid = i32::try_from(a[0].as_i64().context("Missing pid")?)?;
            let sig = i32::try_from(a[1].as_i64().context("Missing signal")?)?;
            // SAFETY: kill 只接受两个整数，失败由 errno 说明原因。
            if unsafe { libc::kill(pid, sig) } < 0 {
                return Err(io::Error::last_os_error().into());
            }
            return Ok(json!(true));
        }
        #[cfg(unix)]
        "signal" if worker::options().is_null() => {
            unix::listen(a[0].as_i64().unwrap_or(-1) as i32, a[1] == true)?
        }
        #[cfg(unix)]
        "signals" => return Ok(json!(unix::take_signals())),
        #[cfg(unix)]
        "ipc" => return ipc::inherit(),
        "open" | "fdWrite" | "fdRead" | "fdClose" | "fdStat" => return jobs::sync_file(op, a),
        "system" => return Ok(system()),
        "submit" => return jobs::submit(a),
        op if op.starts_with("worker") => return worker::dispatch(op, a),
        "exit" | "chdir" if !worker::options().is_null() => bail!("Not allowed in a worker"),
        "control" => return jobs::control(a),
        "poll" => return Ok(jobs::poll()),
        "cwd" => return Ok(json!(env::current_dir()?)),
        "chdir" => env::set_current_dir(path()?)?,
        "time" => return Ok(json!(START.elapsed().as_nanos().to_string())),
        "exit" => process::exit(a[0].as_i64().unwrap_or(0) as i32),
        "stdin" => return stdin_chunk(),
        "readStdin" => {
            let mut data = Vec::new();
            io::stdin().lock().read_to_end(&mut data)?;
            return Ok(Value::String(B64.encode(data)));
        }
        "stdout" => {
            let mut w = io::stdout().lock();
            w.write_all(&B64.decode(s(0)?)?)?;
            w.flush()?;
        }
        "stderr" => io::stderr().lock().write_all(&B64.decode(s(0)?)?)?,
        "spawn" => return spawn(a),
        "readFile" => return Ok(json!(B64.encode(fs::read(path()?)?))),
        "writeFile" => {
            let mut file = fs::OpenOptions::new();
            let flags = s(2)?;
            ensure!(
                matches!(
                    flags,
                    "w" | "wx" | "w+" | "wx+" | "a" | "ax" | "a+" | "ax+" | "r+"
                ),
                "Unsupported open flags"
            );
            file.create(flags != "r+")
                .write(true)
                .create_new(flags.contains('x'))
                .truncate(flags.starts_with('w'))
                .append(flags.starts_with('a'));
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                file.mode(a[3].as_u64().unwrap_or(0o666) as u32);
            }
            let data = B64.decode(s(1)?)?;
            file.open(path()?)?.write_all(&data)?;
        }
        "mkdir" => {
            let mut dir = fs::DirBuilder::new();
            dir.recursive(a[1] == true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dir.mode(a[2].as_u64().unwrap_or(0o777) as u32);
            }
            let created = a[1] == true && !path()?.exists();
            dir.create(path()?)?;
            return Ok(json!(created));
        }
        "mkdtemp" => {
            let p = path()?;
            let dir = tempfile::Builder::new()
                .prefix(p.file_name().unwrap_or_default())
                .tempdir_in(p.parent().unwrap_or(Path::new(".")))?;
            return Ok(json!(dir.keep()));
        }
        "readdir" => {
            let mut rows = Vec::new();
            for item in fs::read_dir(path()?)? {
                let item = item?;
                let kind = item.file_type()?;
                rows.push(json!({"name":item.file_name().to_string_lossy(),"directory":kind.is_dir(),"file":kind.is_file(),"link":kind.is_symlink()}));
            }
            rows.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            return Ok(json!(rows));
        }
        "realpath" => return Ok(json!(fs::canonicalize(path()?)?)),
        "readlink" => return Ok(json!(fs::read_link(path()?)?)),
        "link" => fs::hard_link(path()?, s(1)?)?,
        #[cfg(unix)]
        "symlink" => std::os::unix::fs::symlink(path()?, s(1)?)?,
        #[cfg(unix)]
        "chmod" => {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                path()?,
                fs::Permissions::from_mode(a[1].as_u64().context("Invalid mode")? as u32),
            )?;
        }
        "access" => {
            #[cfg(unix)]
            {
                let path = std::ffi::CString::new(s(0)?)?;
                // 路径在系统调用返回前保持有效。
                if unsafe { libc::access(path.as_ptr(), a[1].as_i64().unwrap_or(0) as i32) } != 0 {
                    return Err(io::Error::last_os_error().into());
                }
            }
            #[cfg(not(unix))]
            fs::metadata(path()?)?;
        }
        "stat" => return Ok(stat(fs::metadata(path()?)?)),
        "lstat" => return Ok(stat(fs::symlink_metadata(path()?)?)),
        "rename" => fs::rename(path()?, s(1)?)?,
        "copyFile" => {
            if a[2] == true {
                io::copy(
                    &mut fs::File::open(path()?)?,
                    &mut fs::File::create_new(s(1)?)?,
                )?;
            } else {
                fs::copy(path()?, s(1)?)?;
            }
        }
        "unlink" => fs::remove_file(path()?)?,
        "rmdir" => fs::remove_dir(path()?)?,
        "rm" => {
            if fs::symlink_metadata(path()?)?.is_dir() {
                if a[1] != true {
                    return Err(io::Error::from(io::ErrorKind::IsADirectory).into());
                }
                fs::remove_dir_all(path()?)?;
            } else {
                fs::remove_file(path()?)?
            }
        }
        "truncate" => fs::OpenOptions::new()
            .write(true)
            .open(path()?)?
            .set_len(a[1].as_u64().context("Expected file length")?)?,
        "random" => {
            let n = a[0].as_u64().context("Invalid byte length")?;
            ensure!(n <= 64 * 1024 * 1024, "Random buffer too large");
            let mut data = vec![0; n as usize];
            getrandom::fill(&mut data).map_err(|e| anyhow::anyhow!("{e}"))?;
            return Ok(json!(B64.encode(data)));
        }
        "digest" => {
            let (d, h) = match s(0)? {
                "sha1" => (
                    &digest::SHA1_FOR_LEGACY_USE_ONLY,
                    hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
                ),
                "sha256" => (&digest::SHA256, hmac::HMAC_SHA256),
                "sha384" => (&digest::SHA384, hmac::HMAC_SHA384),
                "sha512" => (&digest::SHA512, hmac::HMAC_SHA512),
                _ => bail!("Unsupported digest algorithm"),
            };
            let data = B64.decode(s(1)?)?;
            let output = if let Some(key) = a[2].as_str() {
                B64.encode(hmac::sign(&hmac::Key::new(h, &B64.decode(key)?), &data).as_ref())
            } else {
                B64.encode(digest::digest(d, &data).as_ref())
            };
            return Ok(json!(output));
        }
        _ => bail!("Unsupported host operation {op}"),
    }
    Ok(Value::Null)
}

pub fn invoke(op: &str, args: &str) -> Result<String, String> {
    if op == "workerFail" {
        return worker::dispatch("workerError", &json!([args]))
            .map(|v| v.to_string())
            .map_err(|e| e.to_string());
    }
    let args: Value = serde_json::from_str(args).map_err(|e| e.to_string())?;
    Ok(match dispatch(op, &args) {
        Ok(value) => json!({"value":value}),
        Err(error) => error_info(&error),
    }
    .to_string())
}

fn error_info(error: &anyhow::Error) -> Value {
    let io = error.downcast_ref::<io::Error>();
    let code = match io.map(io::Error::kind) {
        #[cfg(unix)]
        _ if io.and_then(io::Error::raw_os_error) == Some(libc::ESRCH) => "ESRCH",
        #[cfg(unix)]
        _ if io.and_then(io::Error::raw_os_error) == Some(libc::EPERM) => "EPERM",
        Some(io::ErrorKind::NotFound) => "ENOENT",
        Some(io::ErrorKind::PermissionDenied) => "EACCES",
        Some(io::ErrorKind::AlreadyExists) => "EEXIST",
        Some(io::ErrorKind::NotADirectory) => "ENOTDIR",
        Some(io::ErrorKind::IsADirectory) => "EISDIR",
        Some(io::ErrorKind::DirectoryNotEmpty) => "ENOTEMPTY",
        Some(io::ErrorKind::AddrInUse) => "EADDRINUSE",
        Some(io::ErrorKind::ConnectionRefused) => "ECONNREFUSED",
        Some(io::ErrorKind::ConnectionReset) => "ECONNRESET",
        Some(io::ErrorKind::TimedOut) => "ETIMEDOUT",
        Some(io::ErrorKind::BrokenPipe) => "EPIPE",
        Some(_) => "EIO",
        None => "EINVAL",
    };
    json!({"error":error.to_string(),"code":code,"errno":io.and_then(io::Error::raw_os_error).map(|n|-n)})
}
