mod cli;
mod commands;
mod graph;
mod install;
mod registry;
mod spec;
mod workspace;

use anyhow::{Context, Result, ensure};
use cli::{Action, Options};
use graph::{LOCK_VERSION, Lock};
use registry::Registry;
use serde_json::Value;
use spec::{Package, Request, Root, split};
use std::{collections::BTreeMap, fs, io::ErrorKind, path::Path};
use workspace::{Members, Project, local};

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(out, "{byte:02x}").unwrap();
    }
    out
}

const SECTIONS: [&str; 3] = ["dependencies", "devDependencies", "optionalDependencies"];

fn read(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(meta) => {
            ensure!(meta.is_file(), "Expected regular file {}", path.display());
            Ok(Some(fs::read_to_string(path)?))
        }
    }
}

fn edit(
    opts: &Options,
    manifest: &mut Value,
    registry: &mut Registry,
    members: &Members,
) -> Result<BTreeMap<String, Package>> {
    let mut added = BTreeMap::new();
    for input in &opts.packages {
        let (alias, selector) = split(input)?;
        if opts.action == Action::Remove {
            let mut found = false;
            for section in SECTIONS.into_iter().chain(["peerDependencies"]) {
                if let Some(map) = manifest.get_mut(section).and_then(Value::as_object_mut) {
                    found |= map.shift_remove(alias).is_some();
                }
            }
            ensure!(found, "{alias} is not a direct dependency");
            continue;
        }
        let section = opts.section.unwrap_or_else(|| {
            SECTIONS
                .into_iter()
                .find(|&s| manifest[s].get(alias).is_some())
                .unwrap_or("dependencies")
        });
        if (members.contains_key(alias) || selector.is_some_and(|s| s.starts_with("workspace:")))
            && local(members, alias, selector.unwrap_or("workspace:*"))?
        {
            ensure!(
                manifest["name"] != alias,
                "A workspace cannot depend on itself"
            );
            let spec = selector.unwrap_or("workspace:*");
            for other in SECTIONS {
                if other != section
                    && let Some(map) = manifest.get_mut(other).and_then(Value::as_object_mut)
                {
                    map.shift_remove(alias);
                }
            }
            manifest[section][alias] = Value::String(spec.into());
            continue;
        }
        let spec = selector.unwrap_or("latest");
        let req = Request::new(alias, spec)?;
        let pkg = registry
            .select(&req)
            .with_context(|| format!("Adding {input}"))?;
        let version = if opts.exact {
            pkg.version.clone()
        } else if req.range.is_none() {
            format!("^{}", pkg.version)
        } else {
            req.selector.to_owned()
        };
        let saved = if alias == req.name {
            version
        } else {
            format!("npm:{}@{version}", req.name)
        };
        added.insert(Request::new(alias, &saved)?.key(), pkg);
        for other in SECTIONS {
            if other != section
                && let Some(map) = manifest.get_mut(other).and_then(Value::as_object_mut)
            {
                map.shift_remove(alias);
            }
        }
        manifest[section][alias] = Value::String(saved);
    }
    Ok(added)
}

fn update(
    opts: &Options,
    doc: &mut Value,
    members: &Members,
    registry: &mut Registry,
    added: &mut BTreeMap<String, Package>,
    changed: &mut Vec<String>,
) -> Result<()> {
    for section in SECTIONS {
        let Some(map) = doc.get_mut(section).and_then(Value::as_object_mut) else {
            continue;
        };
        for (name, value) in map.iter_mut() {
            if !opts.packages.is_empty() && !opts.packages.contains(name) {
                continue;
            }
            let spec = value.as_str().context("Expected a version string")?;
            if local(members, name, spec)? {
                changed.push(format!("{name} (workspace)"));
                continue;
            }
            let req = Request::new(name, spec)?;
            let pkg = registry.select(&if opts.latest {
                Request::new(req.name, "latest")?
            } else {
                Request::new(name, spec)?
            })?;
            if opts.latest {
                let prefix = if req.selector.starts_with('~') {
                    "~"
                } else if node_semver::Version::parse(req.selector).is_ok() {
                    ""
                } else {
                    "^"
                };
                let alias = if req.name == name {
                    String::new()
                } else {
                    format!("npm:{}@", req.name)
                };
                *value = Value::String(format!("{alias}{prefix}{}", pkg.version));
            }
            changed.push(format!("{name}@{}", pkg.version));
            added.insert(Request::new(name, value.as_str().unwrap())?.key(), pkg);
        }
    }
    Ok(())
}

fn run(opts: Options) -> Result<String> {
    if opts.action == Action::Help {
        return Ok(cli::HELP.into());
    }
    let cwd = std::env::current_dir()?;
    let find = || {
        Project::find(&cwd, opts.action == Action::Add)?
            .context("No package.json found. Use gelato init or gelato add <package> to start.")
    };
    let dir = find()?.dir;
    let _guard = install::project_lock(&dir, &opts.cache)?;
    let mut project = find()?;
    ensure!(project.dir == dir, "Workspace root changed during install");
    let members = project.members()?;
    let targets = project.select(opts.workspace.as_deref(), opts.all)?;
    let mut old: Option<Lock> = read(&dir.join("gelato.lock"))?
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .context("Invalid gelato.lock")?;
    if let Some(lock) = &old {
        ensure!(
            lock.lockfile_version == LOCK_VERSION,
            "Unsupported gelato.lock version"
        );
    }
    let mut registry = Registry::new(&opts)?;
    let mut added = BTreeMap::new();
    let mut writes = BTreeMap::new();
    let mut lines = Vec::new();
    for path in &targets {
        let doc = project.files.get_mut(path).unwrap();
        serde_json::from_value::<Root>(doc.clone())
            .context("Invalid dependencies in package.json")?;
        let original = doc.clone();
        match opts.action {
            Action::Update => update(&opts, doc, &members, &mut registry, &mut added, &mut lines)?,
            Action::Add | Action::Remove => {
                added.extend(edit(&opts, doc, &mut registry, &members)?)
            }
            _ => (),
        }
        if *doc != original {
            writes.insert(
                Path::new(path).join("package.json"),
                serde_json::to_string_pretty(doc)? + "\n",
            );
        }
    }
    if opts.action == Action::Update {
        for name in &opts.packages {
            ensure!(
                targets.iter().any(|path| SECTIONS
                    .iter()
                    .any(|s| project.files[path][s].get(name).is_some())),
                "{name} is not a direct dependency"
            );
        }
        if opts.packages.is_empty() && targets.iter().any(String::is_empty) {
            old = None;
        }
    }
    let root = serde_json::from_value(project.files[""].clone())?;
    let lock = Lock::resolve(
        root,
        project.members()?,
        old.as_ref(),
        added,
        &mut registry,
        opts.frozen,
    )?;
    let layout = lock.layout(opts.production)?;
    let new_lock = if old.as_ref() == Some(&lock) {
        None
    } else {
        Some(serde_json::to_string_pretty(&lock)? + "\n")
    };
    install::apply(
        &dir,
        &layout,
        &mut registry,
        &lock.workspaces,
        writes,
        new_lock.as_deref(),
    )?;
    if opts.action != Action::Update {
        for input in &opts.packages {
            let name = split(input)?.0;
            if opts.action == Action::Remove {
                lines.push(format!("- {name}"));
            } else if members.contains_key(name) && !layout.contains_key(name) {
                lines.push(format!("+ {name} (workspace)"));
            } else {
                let key = members
                    .iter()
                    .find(|(_, m)| m.path == targets[0])
                    .map(|(m, _)| format!("{m}/node_modules/{name}"));
                if let Some(pkg) = key
                    .and_then(|k| layout.get(&k))
                    .or_else(|| layout.get(name))
                {
                    lines.push(format!("+ {name}@{}", pkg.version));
                }
            }
        }
    }
    lines.push(format!(
        "Installed {} packages ({} downloaded, {} cached)",
        layout.len() + members.len(),
        registry.downloads,
        registry.hits
    ));
    Ok(lines.join("\n"))
}

pub fn command(input: &str) -> (i32, String) {
    if input.split('\0').any(|s| s == "--watch") {
        let outcome = crate::watch::command(input.split('\0').collect());
        if outcome.0 >= 0 {
            return outcome;
        }
    }
    let mut args = input.split('\0');
    let cmd = args.next().unwrap_or("");
    if matches!(cmd, "run" | "x" | "init") {
        return commands::execute(cmd, args.collect()).unwrap_or_else(|e| (1, format!("{e:#}")));
    }
    match Options::parse(input) {
        Err(e) => (2, format!("{e}\n{}", cli::HELP)),
        Ok(opts) => match run(opts) {
            Ok(message) => (0, message),
            Err(e) => (1, format!("{e:#}")),
        },
    }
}
