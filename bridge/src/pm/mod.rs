mod cli;
mod graph;
mod install;
mod registry;
mod spec;

use anyhow::{Context, Result, bail, ensure};
use cli::{Action, Options};
use graph::{LOCK_VERSION, Lock};
use registry::Registry;
use serde_json::{Value, json};
use spec::{Package, Request, Root, split};
use std::{collections::BTreeMap, fs, io::ErrorKind, path::Path};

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
        let section = opts.section.unwrap_or_else(|| {
            SECTIONS
                .into_iter()
                .find(|&s| manifest[s].get(alias).is_some())
                .unwrap_or("dependencies")
        });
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

fn run(opts: Options) -> Result<String> {
    if opts.action == Action::Help {
        return Ok(cli::HELP.into());
    }
    let project = std::env::current_dir()?;
    let _guard = install::project_lock(&project, &opts.cache)?;
    let manifest_path = project.join("package.json");
    let lock_path = project.join("gelato.lock");
    let raw = read(&manifest_path)?;
    let mut manifest: Value = match &raw {
        Some(s) => serde_json::from_str(s.trim_start_matches('\u{feff}'))
            .context("Cannot parse package.json")?,
        None if opts.action == Action::Add => json!({"private":true}),
        None => bail!(
            "No package.json in {}. Use gelato add <package> to start.",
            project.display()
        ),
    };
    ensure!(manifest.is_object(), "package.json must be an object");
    serde_json::from_value::<Root>(manifest.clone())
        .context("Invalid dependencies in package.json")?;
    let lock_text = read(&lock_path)?;
    let old: Option<Lock> = lock_text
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
    let added = edit(&opts, &mut manifest, &mut registry)?;
    let root = serde_json::from_value(manifest.clone())?;
    let lock = Lock::resolve(root, old.as_ref(), added, &mut registry, opts.frozen)?;
    let layout = lock.layout(opts.production)?;
    let new_manifest = if opts.action == Action::Install {
        None
    } else {
        Some(serde_json::to_string_pretty(&manifest)? + "\n")
    };
    let new_lock = if old.as_ref() == Some(&lock) {
        None
    } else {
        Some(serde_json::to_string_pretty(&lock)? + "\n")
    };
    install::apply(
        &project,
        &layout,
        &mut registry,
        new_manifest.as_deref(),
        new_lock.as_deref(),
    )?;
    let mut lines = Vec::new();
    for input in &opts.packages {
        let name = split(input)?.0;
        if opts.action == Action::Remove {
            lines.push(format!("- {name}"));
        } else if let Some(pkg) = layout.get(name) {
            lines.push(format!("+ {name}@{}", pkg.version));
        }
    }
    lines.push(format!(
        "Installed {} packages ({} downloaded, {} cached)",
        layout.len(),
        registry.downloads,
        registry.hits
    ));
    Ok(lines.join("\n"))
}

pub fn command(input: &str) -> (i32, String) {
    match Options::parse(input) {
        Err(e) => (2, format!("{e}\n{}", cli::HELP)),
        Ok(opts) => match run(opts) {
            Ok(message) => (0, message),
            Err(e) => (1, format!("{e:#}")),
        },
    }
}
