use super::{
    registry::Registry,
    spec::{Package, validate_name},
};
use anyhow::{Context, Result, bail, ensure};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, ErrorKind, Read},
    path::{Path, PathBuf},
};

const STATE: &str = "node_modules/.gelato-state.json";
const MAX_UNPACKED: u64 = 512 * 1024 * 1024;

pub fn project_lock(project: &Path, cache: &Path) -> Result<File> {
    let dir = cache.join("locks");
    fs::create_dir_all(&dir)?;
    let key = super::hex(&Sha256::digest(project.as_os_str().as_encoded_bytes()));
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(key))?;
    file.lock()?;
    Ok(file)
}

fn unpack(data: &[u8], dest: &Path, pkg: &Package) -> Result<Value> {
    fs::create_dir_all(dest)?;
    let decoder = GzDecoder::new(data).take(MAX_UNPACKED + 1);
    let mut tar = tar::Archive::new(decoder);
    let mut total = 0_u64;
    let mut prefix = None;
    for (i, entry) in tar.entries()?.enumerate() {
        ensure!(i < 100_000, "Too many files in tarball");
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        ensure!(
            kind.is_file() || kind.is_dir(),
            "Unsupported link or special file in tarball"
        );
        let bytes = entry.path_bytes();
        let name = std::str::from_utf8(&bytes)?.trim_end_matches('/');
        let mut parts = name.split('/');
        let top = parts.next().context("Missing package prefix")?;
        ensure!(
            safe_component(top) && top == prefix.get_or_insert_with(|| top.to_string()),
            "Invalid tarball prefix"
        );
        let mut path = dest.to_owned();
        // Some npm archives contain package/./dist. Keep every other component
        // check and create_new so normalized aliases cannot replace a file.
        for component in parts.filter(|part| *part != ".") {
            ensure!(safe_component(component), "Unsafe tarball path {name:?}");
            path.push(component);
        }
        if kind.is_dir() {
            fs::create_dir_all(path)?;
            continue;
        }
        ensure!(path != dest, "File outside package directory");
        total = total.saturating_add(entry.size());
        ensure!(total <= MAX_UNPACKED, "Unpacked package is too large");
        fs::create_dir_all(path.parent().unwrap())?;
        let mut file = match File::create_new(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                // agent-base ships both ./dist/index.js and dist/index.js.
                // Never replace the first copy. Compare in bounded chunks.
                let name = name.to_owned();
                let mut previous = File::open(&path)?;
                let meta = previous.metadata()?;
                ensure!(
                    meta.is_file() && meta.len() == entry.size(),
                    "Conflicting archive entry {name}"
                );
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    ensure!(
                        (meta.permissions().mode() & 0o111 != 0)
                            == (entry.header().mode()? & 0o111 != 0),
                        "Conflicting archive entry {name}"
                    );
                }
                let mut incoming = [0; 8192];
                let mut existing = [0; 8192];
                let mut left = entry.size();
                while left != 0 {
                    let n = entry.read(&mut incoming)?;
                    ensure!(n != 0, "Truncated tarball entry");
                    previous.read_exact(&mut existing[..n])?;
                    ensure!(
                        incoming[..n] == existing[..n],
                        "Conflicting archive entry {name}"
                    );
                    left -= n as u64;
                }
                continue;
            }
            Err(error) => return Err(error).with_context(|| format!("Cannot create {name}")),
        };
        ensure!(
            io::copy(&mut entry, &mut file)? == entry.size(),
            "Truncated tarball entry"
        );
        #[cfg(unix)]
        if entry.header().mode()? & 0o111 != 0 {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o755))?;
        }
    }
    // 消费压缩流剩余部分，检查 gzip 校验值及实际解压上限。
    let mut decoder = tar.into_inner();
    io::copy(&mut decoder, &mut io::sink())?;
    ensure!(decoder.limit() > 0, "Unpacked archive exceeds size limit");
    let manifest =
        super::read(&dest.join("package.json"))?.context("Tarball has no package.json")?;
    let meta: Value = serde_json::from_str(manifest.trim_start_matches('\u{feff}'))?;
    ensure!(
        meta["name"] == pkg.name && meta["version"] == pkg.version,
        "Tarball package.json does not match {}",
        pkg.id()
    );
    Ok(meta)
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    packages: BTreeSet<String>,
    bins: BTreeSet<String>,
    #[serde(default)]
    links: BTreeSet<String>,
}

#[cfg(unix)]
fn link_bins(
    modules: &Path,
    target: &str,
    meta: &Value,
    state: &mut State,
    local: Option<&Path>,
) -> Result<()> {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let (parent, alias) = target
        .rsplit_once("/node_modules/")
        .map_or((None, target), |(p, a)| (Some(p), a));
    let folder = parent.map_or_else(
        || modules.to_path_buf(),
        |p| modules.join(p).join("node_modules"),
    );
    let bin = folder.join(".bin");
    let mut link = |name: &str, path: &str| -> Result<()> {
        ensure!(
            !name.contains('/') && safe_component(name),
            "Invalid executable name {name:?}"
        );
        let path = path.strip_prefix("./").unwrap_or(path);
        ensure!(
            path.split('/').all(safe_component),
            "Unsafe executable path {path:?}"
        );
        let source = Path::new(alias).join(path);
        let file = local.map_or_else(|| folder.join(&source), |root| root.join(path));
        if !file.is_file() {
            return Ok(());
        }
        fs::create_dir_all(&bin)?;
        let dest = bin.join(name);
        if fs::symlink_metadata(&dest).is_ok() {
            return Ok(());
        }
        if local.is_none() {
            fs::set_permissions(file, fs::Permissions::from_mode(0o755))?;
        }
        symlink(Path::new("..").join(source), dest)?;
        if parent.is_none() {
            state.bins.insert(name.into());
        }
        Ok(())
    };
    match &meta["bin"] {
        Value::String(path) => link(alias.rsplit('/').next().unwrap(), path)?,
        Value::Object(map) => {
            for (name, path) in map {
                if let Some(path) = path.as_str() {
                    link(name, path)?;
                }
            }
        }
        _ => (),
    }
    Ok(())
}

fn safe_component(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && !name.contains(['\\', ':', '\0'])
        && (!cfg!(windows) || !name.ends_with([' ', '.']))
}

fn directory(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) => ensure!(
            m.is_dir(),
            "Expected a real directory at {}",
            path.display()
        ),
        Err(e) if e.kind() == ErrorKind::NotFound => fs::create_dir(path)?,
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

// 每个成员的冲突版本安装在其真实目录中。禁止经工作区链接向源目录写入。
fn stage(
    project: &Path,
    next: &Path,
    rel: &Path,
    layout: Vec<(&str, &Package)>,
    registry: &mut Registry,
    members: &super::workspace::Members,
    paths: &mut Vec<PathBuf>,
) -> Result<()> {
    let project = project.join(rel);
    let next = next.join(rel);
    let staged = next.join("node_modules");
    fs::create_dir_all(&staged)?;
    let mut state = State::default();
    for (target, pkg) in layout {
        let data = registry
            .archive(pkg)
            .with_context(|| format!("Fetching {}", pkg.id()))?;
        let _meta = unpack(&data, &staged.join(target), pkg)
            .with_context(|| format!("Unpacking {}", pkg.id()))?;
        #[cfg(unix)]
        link_bins(&staged, target, &_meta, &mut state, None)?;
        if !target.contains("/node_modules/") {
            state.packages.insert(target.to_string());
        }
    }

    if rel.as_os_str().is_empty() {
        for (name, member) in members {
            let link = staged.join(name);
            fs::create_dir_all(link.parent().unwrap())?;
            let mut path = PathBuf::from("..");
            if name.starts_with('@') {
                path.push("..");
            }
            path.push(&member.path);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&path, &link)?;
            #[cfg(windows)]
            std::os::windows::fs::symlink_dir(&path, &link)?;
            #[cfg(unix)]
            {
                let local = project.join(&member.path);
                let meta = super::workspace::manifest(&local)?
                    .context("Workspace disappeared during install")?;
                link_bins(&staged, name, &meta, &mut state, Some(&local))?;
            }
            state.links.insert(name.clone());
            state.packages.insert(name.clone());
        }
    }
    let modules = project.join("node_modules");
    directory(&modules)?;
    let previous: State = super::read(&project.join(STATE))?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .context("Invalid node_modules installation state")?
        .unwrap_or_default();

    for name in previous.packages.union(&state.packages) {
        validate_name(name)?;
        if let Some((scope, _)) = name.split_once('/') {
            directory(&modules.join(scope))?;
        }
        let dest = modules.join(name);
        if let Ok(meta) = fs::symlink_metadata(&dest) {
            ensure!(
                (meta.is_dir()
                    && (previous.packages.contains(name) || dest.join("package.json").is_file()))
                    || (meta.is_symlink() && previous.links.contains(name)),
                "Refusing to replace unmanaged path {}",
                dest.display()
            );
        }
        paths.push(rel.join("node_modules").join(name));
    }
    if !state.bins.is_empty() || !previous.bins.is_empty() {
        let bin = modules.join(".bin");
        directory(&bin)?;
        for name in previous.bins.union(&state.bins) {
            ensure!(
                !name.contains('/') && safe_component(name),
                "Invalid bin entry in installation state"
            );
            let path = bin.join(name);
            if let Ok(meta) = fs::symlink_metadata(&path) {
                ensure!(
                    meta.is_symlink(),
                    "Refusing to replace unmanaged file {}",
                    path.display()
                );
            }
            paths.push(rel.join("node_modules/.bin").join(name));
        }
    }
    fs::write(next.join(STATE), serde_json::to_vec(&state)?)?;
    paths.push(rel.join(STATE));

    Ok(())
}

pub fn apply(
    project: &Path,
    layout: &BTreeMap<String, &Package>,
    registry: &mut Registry,
    members: &super::workspace::Members,
    mut files: BTreeMap<PathBuf, String>,
    lock: Option<&str>,
) -> Result<()> {
    let temp = tempfile::Builder::new()
        .prefix(".gelato-")
        .tempdir_in(project)?;
    let next = temp.path().join("next");
    let backup = temp.path().join("backup");
    let mut paths = Vec::new();
    let mut trees = BTreeMap::new();
    trees.insert("", Vec::new());
    for member in members.values() {
        trees.insert(member.path.as_str(), Vec::new());
    }
    for (target, pkg) in layout {
        let (dir, name) = target
            .split_once("/node_modules/")
            .and_then(|(key, rest)| members.get(key).map(|m| (m.path.as_str(), rest)))
            .unwrap_or(("", target.as_str()));
        trees.get_mut(dir).unwrap().push((name, *pkg));
    }
    for (rel, tree) in trees {
        stage(
            project,
            &next,
            Path::new(rel),
            tree,
            registry,
            members,
            &mut paths,
        )?;
    }
    if let Some(lock) = lock {
        files.insert("gelato.lock".into(), lock.into());
    }
    for (name, text) in files {
        let path = next.join(&name);
        fs::write(&path, text)?;
        if let Ok(meta) = fs::metadata(project.join(&name)) {
            fs::set_permissions(path, meta.permissions())?;
        }
        paths.push(name);
    }
    let mut swapped = Vec::new();
    for path in paths {
        if let Err(e) = replace(project, &next, &backup, &path, &mut swapped) {
            for item in swapped.into_iter().rev() {
                if let Err(undo) = item.rollback() {
                    let retained = temp.keep();
                    bail!(
                        "Install failed ({e}), rollback failed ({undo}). Backups at {}",
                        retained.display()
                    );
                }
            }
            return Err(e).with_context(|| format!("Replacing {}", path.display()));
        }
    }
    Ok(())
}

struct Change {
    dest: PathBuf,
    saved: Option<PathBuf>,
    placed: Option<PathBuf>,
}

// 包目录被移走后 .bin 中的相对链接可能暂时悬空，不能跟随链接判断存在性。
fn present(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn replace(
    project: &Path,
    next: &Path,
    backup: &Path,
    path: &Path,
    changes: &mut Vec<Change>,
) -> io::Result<()> {
    let dest = project.join(path);
    let src = next.join(path);
    let saved = if present(&dest)? {
        let saved = backup.join(path);
        fs::create_dir_all(saved.parent().unwrap())?;
        fs::rename(&dest, &saved)?;
        Some(saved)
    } else {
        None
    };
    changes.push(Change {
        dest,
        saved,
        placed: None,
    });
    let change = changes.last_mut().unwrap();
    if present(&src)? {
        fs::rename(&src, &change.dest)?;
        change.placed = Some(src);
    }
    Ok(())
}

impl Change {
    fn rollback(self) -> io::Result<()> {
        if let Some(src) = self.placed {
            fs::rename(&self.dest, src)?;
        }
        if let Some(saved) = self.saved {
            fs::rename(saved, self.dest)?;
        }
        Ok(())
    }
}
