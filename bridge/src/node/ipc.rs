//! fork 通过独立的 Unix socketpair 传输有长度前缀的消息，和 stdio 互不占用。
use super::{
    jobs::{LOCAL, POOL, Task},
    *,
};
use std::os::{
    fd::{AsRawFd, FromRawFd},
    unix::net::UnixStream,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const KEY: &str = "GELATO_IPC_FD";
const LIMIT: usize = 128 << 20;

pub(super) fn prepare(
    cmd: &mut tokio::process::Command,
    mode: &str,
) -> Result<(UnixStream, UnixStream)> {
    ensure!(matches!(mode, "json" | "advanced"), "Unknown IPC mode");
    let (parent, child) = UnixStream::pair()?;
    let fd = child.as_raw_fd();
    cmd.env(KEY, format!("{fd}:{mode}"));
    // SAFETY: exec 前只在子进程修改继承的描述符，父进程仍保留 CLOEXEC。
    unsafe {
        cmd.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((parent, child))
}

pub(super) fn inherit() -> Result<Value> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static TAKEN: AtomicBool = AtomicBool::new(false);
    if !worker::options().is_null() || TAKEN.swap(true, Ordering::Relaxed) {
        return Ok(Value::Null);
    }
    let Ok(spec) = env::var(KEY) else {
        return Ok(Value::Null);
    };
    let (fd, mode) = spec.split_once(':').context("Invalid IPC descriptor")?;
    let fd: i32 = fd.parse()?;
    ensure!(
        fd > 2 && matches!(mode, "advanced" | "json"),
        "Invalid IPC channel"
    );
    let mut addr = std::mem::MaybeUninit::<libc::sockaddr_storage>::uninit();
    let mut len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    // SAFETY: 仅接管 exec 继承的 Unix socket 一次，getpeername 成功后才访问地址类型。
    let stream = unsafe {
        ensure!(
            libc::fcntl(fd, libc::F_GETFD) == 0
                && libc::getpeername(fd, addr.as_mut_ptr().cast(), &mut len) == 0
                && (*addr.as_ptr()).ss_family as i32 == libc::AF_UNIX,
            "Invalid inherited IPC descriptor"
        );
        ensure!(
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) == 0,
            "Cannot protect IPC descriptor"
        );
        UnixStream::from_raw_fd(fd)
    };
    Ok(json!([connect(stream)?, mode]))
}
pub(super) fn connect(stream: UnixStream) -> Result<u64> {
    let _guard = POOL.enter();
    stream.set_nonblocking(true)?;
    let (mut read, mut write) = tokio::net::UnixStream::from_std(stream)?.into_split();
    let task = LOCAL.with(Task::new);
    let id = task.id;
    let mut rx = task.channel();
    task.clone().spawn(async move {
        let receive = async {
            loop {
                let len = match read.read_u32().await {
                    Ok(n) => n as usize,
                    Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                        return Ok::<_, anyhow::Error>(());
                    }
                    Err(e) => return Err(e.into()),
                };
                ensure!(len <= LIMIT, "IPC frame too large");
                let mut frame = vec![0; len];
                read.read_exact(&mut frame).await?;
                task.send("message", Value::String(String::from_utf8(frame)?));
            }
        };
        let send = async {
            while let Some(cmd) = rx.recv().await {
                if cmd[0] == "disconnect" {
                    break;
                }
                let text = cmd[1].as_str().context("Invalid IPC frame")?;
                ensure!(text.len() <= LIMIT, "IPC frame too large");
                write.write_u32(text.len() as u32).await?;
                write.write_all(text.as_bytes()).await?;
                task.send("sent", Value::Null);
            }
            write.shutdown().await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! { r=receive=>r, w=send=>w }
    });
    Ok(id)
}
