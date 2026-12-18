//! 系统信号只在主线程订阅，信号处理器绝不进入 V8。
use super::*;
use std::sync::{
    Mutex,
    atomic::{AtomicU32, Ordering},
};

static PENDING: AtomicU32 = AtomicU32::new(0);
static SAVED: Mutex<BTreeMap<i32, libc::sigaction>> = Mutex::new(BTreeMap::new());
extern "C" fn notify(number: libc::c_int) {
    PENDING.fetch_or(1u32 << number, Ordering::Relaxed);
}
pub(super) fn take_signals() -> u32 {
    PENDING.swap(0, Ordering::Relaxed)
}
pub(super) fn listen(number: i32, enabled: bool) -> Result<()> {
    ensure!(
        matches!(
            number,
            libc::SIGINT
                | libc::SIGTERM
                | libc::SIGHUP
                | libc::SIGQUIT
                | libc::SIGUSR1
                | libc::SIGUSR2
                | libc::SIGWINCH
        ),
        "Unknown signal"
    );
    let mut saved = SAVED.lock().unwrap();
    if enabled && !saved.contains_key(&number) {
        // SAFETY: 两个 sigaction 在 syscall 期间有效，notify 仅执行一次无锁原子操作。
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            let mut old = std::mem::zeroed();
            action.sa_sigaction = notify as *const () as _;
            action.sa_flags = libc::SA_RESTART;
            libc::sigemptyset(&mut action.sa_mask);
            if libc::sigaction(number, &action, &mut old) != 0 {
                return Err(io::Error::last_os_error().into());
            }
            saved.insert(number, old);
        }
    } else if !enabled && let Some(old) = saved.remove(&number) {
        // SAFETY: old 是为同一个信号保存的内核配置。
        if unsafe { libc::sigaction(number, &old, std::ptr::null_mut()) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        PENDING.fetch_and(!(1u32 << number), Ordering::Relaxed);
    }
    Ok(())
}
static ORIGINAL_TTY: Mutex<Option<libc::termios>> = Mutex::new(None);

extern "C" fn restore_tty() {
    let _ = raw_mode(false);
}

pub(super) fn raw_mode(enable: bool) -> Result<()> {
    let mut saved = ORIGINAL_TTY.lock().unwrap();
    // SAFETY: 只在标准输入确实是终端时改变模式，并在正常退出时恢复。
    unsafe {
        if enable && saved.is_none() {
            let mut attr = std::mem::MaybeUninit::uninit();
            if libc::tcgetattr(0, attr.as_mut_ptr()) < 0 {
                return Err(io::Error::last_os_error().into());
            }
            let old = attr.assume_init();
            let mut raw = old;
            libc::cfmakeraw(&mut raw);
            raw.c_oflag |= libc::OPOST;
            static RESTORE: std::sync::Once = std::sync::Once::new();
            RESTORE.call_once(|| {
                libc::atexit(restore_tty);
            });
            if libc::tcsetattr(0, libc::TCSANOW, &raw) < 0 {
                return Err(io::Error::last_os_error().into());
            }
            *saved = Some(old);
        } else if !enable && let Some(old) = saved.as_ref() {
            if libc::tcsetattr(0, libc::TCSANOW, old) < 0 {
                return Err(io::Error::last_os_error().into());
            }
            *saved = None;
        }
    }
    Ok(())
}
pub(super) fn window(fd: i32) -> Value {
    // SAFETY: ioctl 写入本地 winsize，重定向时返回普通终端的默认大小。
    let mut size = std::mem::MaybeUninit::<libc::winsize>::uninit();
    unsafe {
        if libc::ioctl(fd, libc::TIOCGWINSZ, size.as_mut_ptr()) == 0 {
            let size = size.assume_init();
            if size.ws_col > 0 && size.ws_row > 0 {
                return json!([size.ws_col, size.ws_row]);
            }
        }
    }
    json!([80, 24])
}
pub(super) fn statfs(path: &str) -> Result<Value> {
    let name = std::ffi::CString::new(path)?;
    let mut data = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: name 是有效 C 字符串，statfs 成功时才读出结果。
    let s = unsafe {
        if libc::statfs(name.as_ptr(), data.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error().into());
        }
        data.assume_init()
    };
    Ok(
        json!({"type":s.f_type,"bsize":s.f_bsize,"blocks":s.f_blocks,"bfree":s.f_bfree,
       "bavail":s.f_bavail,"files":s.f_files,"ffree":s.f_ffree}),
    )
}
