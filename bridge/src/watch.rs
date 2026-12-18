//! A supervisor keeps the V8 isolate in a disposable child process. Module and
//! tsconfig resolution report paths, not source text, over a private socket.
#[cfg(unix)]
mod unix {
    use anyhow::{Context, Result};
    use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
    use std::{
        collections::HashSet,
        env, io,
        os::unix::{ffi::OsStrExt, net::UnixDatagram},
        path::{Path, PathBuf},
        process::Stdio,
        sync::LazyLock,
        time::Duration,
    };
    use tokio::{
        process::{Child, Command},
        signal::unix::{SignalKind, signal},
        sync::mpsc,
        time::{Instant, sleep_until, timeout},
    };

    const CHANNEL: &str = "_GELATO_WATCH_CHANNEL";
    static REPORT: LazyLock<Option<UnixDatagram>> = LazyLock::new(|| {
        let path = env::var_os(CHANNEL)?;
        let sock = UnixDatagram::unbound().ok()?;
        sock.connect(path).ok()?;
        sock.set_write_timeout(Some(Duration::from_millis(200)))
            .ok()?;
        Some(sock)
    });
    pub fn report(path: &Path) {
        if let Some(sock) = &*REPORT {
            let _ = sock.send(path.as_os_str().as_bytes());
        }
    }

    #[derive(Default)]
    struct Graph {
        files: HashSet<PathBuf>,
        dirs: HashSet<PathBuf>,
    }

    impl Graph {
        fn track(&mut self, watcher: &mut RecommendedWatcher, path: &Path) -> Result<()> {
            let path = std::path::absolute(path)?;
            let Some(parent) = path.parent() else {
                return Ok(());
            };
            let Ok(parent) = parent.canonicalize() else {
                return Ok(());
            };
            let Some(name) = path.file_name() else {
                return Ok(());
            };
            if self.dirs.insert(parent.clone()) {
                watcher.watch(&parent, RecursiveMode::NonRecursive)?;
            }
            self.files.insert(parent.join(name));
            Ok(())
        }
        fn matches(&self, e: Event) -> bool {
            if crate::node::watch::event_type(e.kind).is_none() {
                return false;
            }
            e.need_rescan() || e.paths.iter().any(|p| self.files.contains(p))
        }
    }

    async fn stop(child: &mut Child) -> io::Result<()> {
        if let Some(pid) = child.id() {
            // The child owns its process group. Stop its helpers on restart too.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGTERM);
            }
            if timeout(Duration::from_millis(800), child.wait())
                .await
                .is_err()
            {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
                child.wait().await?;
            }
        }
        Ok(())
    }

    async fn supervise(args: &[&str], entry: &Path) -> Result<i32> {
        let mut interrupt = signal(SignalKind::interrupt())?;
        let mut terminate = signal(SignalKind::terminate())?;
        let dir = tempfile::Builder::new().prefix("gelato-watch-").tempdir()?;
        let channel = dir.path().join("modules");
        let socket = tokio::net::UnixDatagram::bind(&channel)?;
        let exe = env::current_exe()?;
        let mut buf = vec![0u8; 16384];
        let mut last: HashSet<PathBuf> = HashSet::new();
        loop {
            let (tx, mut changes) = mpsc::unbounded_channel();
            let mut watcher = notify::recommended_watcher(move |e: notify::Result<Event>| {
                let _ = tx.send(e);
            })?;
            let mut graph = Graph::default();
            graph.track(&mut watcher, entry)?;
            for name in ["tsconfig.json", "package.json"] {
                graph.track(&mut watcher, &entry.with_file_name(name))?;
            }
            let mut child = Command::new(&exe)
                .args(args)
                .env(CHANNEL, &channel)
                .stdin(Stdio::inherit())
                .process_group(0)
                .kill_on_drop(true)
                .spawn()
                .context("Start watched program")?;
            let mut running = true;
            let mut restart = None;
            let shutdown = loop {
                tokio::select! {
                    _ = interrupt.recv()=>break Some(130),
                    _ = terminate.recv()=>break Some(143),
                    result = child.wait(), if running => {
                        let status=result?;
                        running=false;
                        if !status.success() {
                            // Keep watching the previous graph on syntax or resolution errors.
                            for p in &last { graph.track(&mut watcher,p)?; }
                        }
                        eprintln!("[gelato] {status}; waiting for changes");
                    }
                    received = socket.recv(&mut buf) => {
                        let len=received?;
                        let path=Path::new(std::ffi::OsStr::from_bytes(&buf[..len]));
                        graph.track(&mut watcher,path)?;
                    }
                    Some(e) = changes.recv() => {
                        if graph.matches(e?) {
                            restart=Some(Instant::now()+Duration::from_millis(100));
                        }
                    }
                    _ = async { if let Some(until)=restart { sleep_until(until).await } }, if restart.is_some()=>break None,
                }
            };
            if running {
                stop(&mut child).await?;
            }
            if let Some(code) = shutdown {
                return Ok(code);
            }
            last = graph.files;
            eprintln!("[gelato] restarting {}", entry.display());
        }
    }

    pub fn run(args: &[&str], entry: &Path) -> Result<i32> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(supervise(args, entry))
    }
}
#[cfg(unix)]
pub use unix::report;
#[cfg(not(unix))]
pub fn report(_: &std::path::Path) {}

pub fn command(mut args: Vec<&str>) -> (i32, String) {
    let mut i = usize::from(args.first() == Some(&"run"));
    let mut found = false;
    while i < args.len() && args[i].starts_with('-') {
        match args[i] {
            "--watch" => {
                found = true;
                args.remove(i);
            }
            "--no-cache" => i += 1,
            "--tsconfig" if args.get(i + 1).is_some_and(|v| !v.is_empty()) => i += 2,
            "--" => {
                i += 1;
                break;
            }
            v if v.starts_with("--tsconfig=") && v != "--tsconfig=" => i += 1,
            flag if found => return (2, format!("Invalid option for --watch: {flag}")),
            _ => break,
        }
    }
    if !found {
        return (-1, String::new());
    }
    let Some(entry) = args.get(i).filter(|v| !v.is_empty()) else {
        return (2, "--watch requires a file".into());
    };
    #[cfg(unix)]
    return unix::run(&args, std::path::Path::new(entry))
        .map(|c| (c, String::new()))
        .unwrap_or_else(|e| (1, format!("{e:#}")));
    #[cfg(not(unix))]
    (
        2,
        format!("--watch is unavailable on this platform: {entry}"),
    )
}
