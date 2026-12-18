use super::{
    cli::{HELP, Options},
    graph::Lock,
    install,
    registry::Registry,
    spec::{Root, split, validate_name},
    workspace::{Project, manifest},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
};
use tempfile::TempDir;

type Outcome = Result<(i32, String)>;

pub fn execute(cmd: &str, args: Vec<&str>) -> Outcome {
    if matches!(args.first(), Some(&"--help" | &"-h")) {
        return Ok((0, HELP.into()));
    }
    match cmd {
        "run" => run(&args),
        "x" => exec(&args),
        _ => init(&args),
    }
}

fn init(args: &[&str]) -> Outcome {
    let mut target = None;
    let mut name = None;
    let mut iter = args.iter().copied();
    while let Some(arg) = iter.next() {
        match arg {
            "-y" | "--yes" => (),
            "--name" => name = Some(iter.next().context("Missing name")?.to_string()),
            _ if !arg.starts_with('-') && target.is_none() => target = Some(arg),
            _ => return Ok((2, HELP.into())),
        }
    }
    let dir = env::current_dir()?.join(target.unwrap_or("."));
    let dir_name = dir
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let mut name = name.unwrap_or_else(|| {
        dir_name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>()
            .trim_matches('-')
            .to_owned()
    });
    if name.is_empty() {
        name = "gelato-app".into();
    }
    validate_name(&name)?;
    fs::create_dir_all(&dir)?;
    let file = dir.join("package.json");
    ensure!(
        fs::symlink_metadata(&file).is_err(),
        "package.json already exists"
    );
    let entry = [
        "index.ts",
        "index.tsx",
        "index.js",
        "index.mjs",
        "index.cjs",
        "src/index.ts",
        "src/index.js",
    ]
    .into_iter()
    .find(|f| dir.join(f).is_file())
    .unwrap_or("index.ts");
    let doc = json!({"name":name,"version":"0.1.0","private":true,"type":"module","scripts":{"start":format!("gelato {entry}")}});
    let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
    writeln!(temp, "{}", serde_json::to_string_pretty(&doc)?)?;
    if !dir.join(entry).is_file() {
        let mut source = fs::File::create_new(dir.join(entry))?;
        writeln!(source, "console.log(\"Hello, Gelato!\")")?;
    }
    temp.persist_noclobber(&file)?;
    Ok((
        0,
        format!("Created {}\nRun gelato run start", file.display()),
    ))
}

fn script_file(file: &Path) -> bool {
    matches!(
        file.extension().and_then(|s| s.to_str()),
        Some("js" | "cjs" | "mjs" | "ts" | "mts" | "tsx" | "jsx")
    )
}

// 只在用户显式运行脚本或可执行命令期间配置 PATH。临时链接和缓存包的生命周期覆盖子进程。
struct Runner {
    exe: PathBuf,
    links: TempDir,
}
// 脚本的 shell 可能还有子进程。没有终端时，调用者往往只向 gelato 发送信号，
// 为脚本建独立进程组并转发。交互运行时保留前台进程组，让终端负责 Ctrl-C。
#[cfg(unix)]
fn script_status(mut command: Command) -> Result<std::process::ExitStatus> {
    use std::{io::IsTerminal, os::unix::process::CommandExt};
    use tokio::signal::unix::{SignalKind, signal};
    if std::io::stdin().is_terminal() {
        return Ok(command.status()?);
    }
    command.process_group(0);
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut interrupt = signal(SignalKind::interrupt())?;
            let mut terminate = signal(SignalKind::terminate())?;
            let mut hangup = signal(SignalKind::hangup())?;
            let mut child = tokio::process::Command::from(command).spawn()?;
            let pid = child.id().context("Missing script PID")? as i32;
            loop {
                let sig = tokio::select! {
                    result=child.wait()=>return Ok(result?),
                    _=interrupt.recv()=>libc::SIGINT,
                    _=terminate.recv()=>libc::SIGTERM,
                    _=hangup.recv()=>libc::SIGHUP,
                };
                // SAFETY: 子进程尚未回收，负 PID 表示刚创建的脚本进程组。
                unsafe {
                    libc::kill(-pid, sig);
                }
            }
        })
}

impl Runner {
    fn new() -> Result<Self> {
        let exe = env::current_exe()?.canonicalize()?;
        let links = tempfile::Builder::new().prefix("gelato-run-").tempdir()?;
        #[cfg(unix)]
        for name in ["gelato", "node"] {
            std::os::unix::fs::symlink(&exe, links.path().join(name))?;
        }
        Ok(Self { exe, links })
    }
    // 工作区的 bin 可能是普通的 JS/TS 源文件。临时包装脚本保留原文件的权限，
    // 同时让 /bin/sh 能像 x 一样执行没有 shebang 的入口。
    fn add_bin(&self, paths: &mut Vec<PathBuf>, bin: PathBuf) -> Result<()> {
        #[cfg(unix)]
        if let Ok(entries) = fs::read_dir(&bin) {
            use std::os::unix::fs::PermissionsExt;
            let mut shims: Option<TempDir> = None;
            for entry in entries.flatten() {
                let Ok(target) = fs::read_link(entry.path()) else {
                    continue;
                };
                if !script_file(&target) {
                    continue;
                }
                let path = bin.join(target);
                let Some(file) = path.to_str() else { continue };
                let Ok(meta) = path.metadata() else { continue };
                if !meta.is_file() {
                    continue;
                }
                if meta.permissions().mode() & 0o111 != 0 {
                    let mut prefix = [0; 2];
                    if fs::File::open(&path)
                        .and_then(|mut f| f.read_exact(&mut prefix))
                        .is_ok()
                        && prefix == *b"#!"
                    {
                        continue;
                    }
                }
                let folder = match &shims {
                    Some(dir) => dir,
                    None => shims.insert(tempfile::tempdir_in(self.links.path())?),
                };
                let shim = folder.path().join(entry.file_name());
                let quoted = file.replace('\'', "'\\''");
                fs::write(
                    &shim,
                    format!("#!/bin/sh\nexec \"$npm_node_execpath\" '{quoted}' \"$@\"\n"),
                )?;
                fs::set_permissions(&shim, fs::Permissions::from_mode(0o700))?;
            }
            // 暂留在 Runner 的临时目录内，子进程结束后一起清理。
            if let Some(dir) = shims {
                paths.push(dir.keep());
            }
        }
        paths.push(bin);
        Ok(())
    }

    fn invoke(&self, mut command: Command, dir: &Path, extra: Option<&Path>) -> Result<i32> {
        let mut paths = Vec::new();
        if let Some(p) = extra {
            self.add_bin(&mut paths, p.to_owned())?;
        }
        for base in dir.ancestors() {
            self.add_bin(&mut paths, base.join("node_modules/.bin"))?;
        }
        paths.push(self.links.path().to_owned());
        paths.push(self.exe.parent().unwrap().to_owned());
        if let Some(existing) = env::var_os("PATH") {
            paths.extend(env::split_paths(&existing).filter(|p| !p.as_os_str().is_empty()));
        }
        command
            .current_dir(dir)
            .env("PATH", env::join_paths(paths)?)
            .env("INIT_CWD", env::current_dir()?)
            .env("npm_execpath", &self.exe)
            .env("npm_node_execpath", &self.exe);
        #[cfg(unix)]
        let status = script_status(command).context("Starting command")?;
        #[cfg(not(unix))]
        let status = command.status().context("Starting command")?;
        #[cfg(unix)]
        if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
            return Ok(128 + signal);
        }
        Ok(status.code().unwrap_or(1))
    }
}

fn run(mut args: &[&str]) -> Outcome {
    let (mut all, mut skip, mut selected) = (false, false, None);
    while let Some((&arg, rest)) = args.split_first() {
        match arg {
            "--workspaces" => all = true,
            "--if-present" => skip = true,
            "-w" | "--workspace" => {
                selected = Some(*rest.first().context("Missing workspace name")?);
                args = &rest[1..];
                continue;
            }
            _ if arg.starts_with("--workspace=") => selected = Some(&arg[12..]),
            _ if arg.starts_with('-') => return Ok((-1, String::new())),
            _ => break,
        }
        args = rest;
    }
    ensure!(
        !(selected.is_some() && all),
        "Choose --workspace or --workspaces"
    );
    let Some(project) = Project::find(&env::current_dir()?, false)? else {
        if skip {
            return Ok((0, String::new()));
        }
        return Ok((-1, String::new()));
    };
    let targets = project.select(selected, all)?;
    let Some((&name, tail)) = args.split_first() else {
        let mut lines = Vec::new();
        for path in targets {
            if let Some(map) = project.files[&path]["scripts"].as_object() {
                for (key, val) in map {
                    lines.push(format!(
                        "{}{}  {}",
                        if path.is_empty() {
                            String::new()
                        } else {
                            format!("{path}:")
                        },
                        key,
                        val.as_str().unwrap_or("")
                    ));
                }
            }
        }
        if lines.is_empty() {
            lines.push("No package scripts".into());
        }
        return Ok((0, lines.join("\n")));
    };
    let tail = tail.strip_prefix(&["--"]).unwrap_or(tail);
    let runner = Runner::new()?;
    for path in targets {
        let dir = project.dir.join(&path);
        let doc = &project.files[&path];
        let scripts = &doc["scripts"];
        if scripts[name].as_str().is_none() {
            if skip {
                continue;
            }
            if !all
                && selected.is_none()
                && (Path::new(name).exists() || name.contains('/') || name.contains('.'))
            {
                return Ok((-1, String::new()));
            }
            bail!("Missing script {name} in {}", dir.display());
        }
        for event in [format!("pre{name}"), name.into(), format!("post{name}")] {
            let Some(script) = scripts[&event].as_str() else {
                continue;
            };
            let values = if event == name { tail } else { &[] };
            #[cfg(unix)]
            let mut cmd = {
                let mut cmd = Command::new("/bin/sh");
                // shell 仅解析清单里的命令，外部参数通过位置参数传入。
                let code = if values.is_empty() {
                    script.to_string()
                } else {
                    format!("{script} \"$@\"")
                };
                cmd.arg("-c").arg(code).arg("gelato").args(values);
                cmd
            };
            #[cfg(windows)]
            let mut cmd = {
                let mut cmd = Command::new("cmd.exe");
                cmd.args(["/d", "/s", "/c", script]).args(values);
                cmd
            };
            cmd.env("npm_lifecycle_event", &event)
                .env("npm_lifecycle_script", script)
                .env("npm_package_json", dir.join("package.json"))
                .env("npm_package_name", doc["name"].as_str().unwrap_or(""))
                .env("npm_package_version", doc["version"].as_str().unwrap_or(""));
            let status = runner.invoke(cmd, &dir, None)?;
            if status != 0 {
                return Ok((status, String::new()));
            }
        }
    }
    Ok((0, String::new()))
}

fn bin_path(dir: &Path, name: &str, explicit: bool) -> Result<PathBuf> {
    let meta = manifest(dir)?.context("Package has no manifest")?;
    let path = match &meta["bin"] {
        serde_json::Value::String(s) => Some(s.as_str()),
        serde_json::Value::Object(map) => map
            .get(name)
            .or_else(|| {
                if map.len() == 1 && !explicit {
                    map.values().next()
                } else {
                    None
                }
            })
            .and_then(|v| v.as_str()),
        _ => None,
    }
    .with_context(|| format!("No unique executable for {name}"))?;
    let file = dir.join(path).canonicalize()?;
    ensure!(
        file.is_file() && file.starts_with(dir.canonicalize()?),
        "Invalid package executable"
    );
    Ok(file)
}

fn exec(mut args: &[&str]) -> Outcome {
    let mut cached_only = false;
    let mut spec = None;
    let mut options = vec!["install"];
    while let Some((&arg, rest)) = args.split_first() {
        match arg {
            "--no-install" => cached_only = true,
            "--package" | "-p" => {
                spec = Some(*rest.first().context("Missing package specifier")?);
                args = &rest[1..];
                continue;
            }
            _ if arg.starts_with("--package=") => spec = Some(&arg[10..]),
            "--offline" => options.push(arg),
            "--registry" | "--cache-dir" => {
                options.push(arg);
                options.push(*rest.first().context("Missing option value")?);
                args = &rest[1..];
                continue;
            }
            _ if arg.starts_with("--registry=") || arg.starts_with("--cache-dir=") => {
                options.push(arg)
            }
            "--" => {
                args = rest;
                break;
            }
            _ if arg.starts_with('-') => return Ok((2, HELP.into())),
            _ => break,
        }
        args = rest;
    }
    let Some((&input, tail)) = args.split_first() else {
        return Ok((2, HELP.into()));
    };
    let (name, version) = split(spec.unwrap_or(input))?;
    let cmd = if spec.is_some() {
        input
    } else {
        name.rsplit('/').next().unwrap()
    };
    validate_name(cmd)?;
    ensure!(!cmd.contains('/'), "Invalid command");
    let cwd = env::current_dir()?;
    let mut file = None;
    if version.is_none() {
        for parent in cwd.ancestors() {
            let dir = parent.join("node_modules");
            let bin = dir.join(".bin").join(cmd);
            if spec.is_none() && name == cmd && bin.is_file() {
                file = Some(bin);
                break;
            }
            let pkg = dir.join(name);
            if pkg.join("package.json").is_file() {
                file = Some(bin_path(&pkg, cmd, spec.is_some())?);
                break;
            }
        }
    }
    let mut temp = None;
    let file = if let Some(file) = file {
        file
    } else {
        ensure!(
            !cached_only,
            "No local executable for {input} (--no-install)"
        );
        let opts = Options::parse(&options.join("\0"))?;
        let mut registry = Registry::new(&opts)?;
        let dir = tempfile::Builder::new().prefix("gelato-x-").tempdir()?;
        let mut root = Root::default();
        root.dependencies
            .insert(name.into(), version.unwrap_or("latest").into());
        let lock = Lock::resolve(
            root,
            Default::default(),
            None,
            Default::default(),
            &mut registry,
            false,
        )?;
        install::apply(
            dir.path(),
            &lock.layout(true)?,
            &mut registry,
            &lock.workspaces,
            Default::default(),
            None,
        )?;
        let file = bin_path(
            &dir.path().join("node_modules").join(name),
            cmd,
            spec.is_some(),
        )?;
        temp = Some(dir);
        file
    };
    let file = file.canonicalize()?;
    let runner = Runner::new()?;
    let mut buf = [0u8; 128];
    let n = fs::File::open(&file)?.read(&mut buf)?;
    let first = String::from_utf8_lossy(&buf[..n]);
    let line = first.lines().next().unwrap_or("");
    let js = script_file(&file)
        || (line.starts_with("#!") && ["node", "gelato", "bun"].iter().any(|s| line.contains(s)));
    let mut child = if js {
        let mut c = Command::new(&runner.exe);
        c.arg(&file);
        c
    } else {
        Command::new(file)
    };
    child.args(tail.strip_prefix(&["--"]).unwrap_or(tail));
    let bin = temp.as_ref().map(|d| d.path().join("node_modules/.bin"));
    Ok((runner.invoke(child, &cwd, bin.as_deref())?, String::new()))
}
