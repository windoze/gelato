use super::{
    read,
    spec::{Root, validate_name},
};
use anyhow::{Context, Result, bail, ensure};
use glob::{MatchOptions, Pattern};
use node_semver::{Range, Version};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub path: String,
    pub version: String,
    #[serde(flatten)]
    pub deps: Root,
}
pub type Members = BTreeMap<String, Member>;

// 路径总是从磁盘清单发现，锁文件里的路径不作为文件操作的输入。
pub struct Project {
    pub dir: PathBuf,
    pub current: String,
    pub files: BTreeMap<String, Value>,
}

pub fn manifest(dir: &Path) -> Result<Option<Value>> {
    let path = dir.join("package.json");
    let Some(text) = read(&path)? else {
        return Ok(None);
    };
    let doc: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .with_context(|| format!("Cannot parse {}", path.display()))?;
    ensure!(doc.is_object(), "{} must be an object", path.display());
    Ok(Some(doc))
}

fn discover(root: &Path, patterns: &Value) -> Result<BTreeMap<String, Value>> {
    let mut files = BTreeMap::new();
    let patterns = patterns
        .get("packages")
        .unwrap_or(patterns)
        .as_array()
        .context("workspaces must be an array or contain packages")?;
    let mut globs = Vec::new();
    let mut max_depth = 0;
    for pattern in patterns {
        let raw = pattern.as_str().context("Expected a workspace glob")?;
        let pat = raw
            .trim_start_matches('!')
            .trim_start_matches("./")
            .trim_end_matches('/');
        ensure!(
            !pat.is_empty() && !pat.starts_with('/') && !pat.split('/').any(|p| p == ".."),
            "Invalid workspace glob: {raw}"
        );
        max_depth = max_depth.max(if pat.contains("**") {
            64
        } else {
            pat.split('/').count()
        });
        globs.push((raw.starts_with('!'), Pattern::new(pat)?));
    }
    let options = MatchOptions {
        require_literal_separator: true,
        ..MatchOptions::new()
    };
    let mut dirs = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = dirs.pop() {
        if depth >= max_depth {
            continue;
        }
        for item in fs::read_dir(&dir)? {
            let item = item?;
            if !item.file_type()?.is_dir() {
                continue;
            }
            let name = item.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Invalid workspace path")?
                .replace(std::path::MAIN_SEPARATOR, "/");
            let mut include = false;
            for (exclude, pat) in &globs {
                if pat.matches_with(&rel, options) {
                    if *exclude {
                        include = false;
                        break;
                    }
                    include = true;
                }
            }
            if include && let Some(doc) = manifest(&path)? {
                files.insert(rel, doc);
            }
            dirs.push((path, depth + 1));
        }
    }
    Ok(files)
}

impl Project {
    pub fn find(cwd: &Path, create: bool) -> Result<Option<Self>> {
        let mut closest = None;
        for dir in cwd.ancestors() {
            if dir.ends_with("node_modules") {
                break;
            }
            let Some(doc) = manifest(dir)? else { continue };
            if let Some(config) = doc.get("workspaces") {
                let mut files = discover(dir, config)?;
                let member = files
                    .keys()
                    .filter(|k| cwd.starts_with(dir.join(k)))
                    .max_by_key(|k| k.len())
                    .cloned();
                if dir == cwd || member.is_some() || closest.is_none() {
                    files.insert(String::new(), doc);
                    return Ok(Some(Self {
                        dir: dir.to_owned(),
                        current: member.unwrap_or_default(),
                        files,
                    }));
                }
            }
            if closest.is_none() {
                closest = Some((dir.to_owned(), doc));
            }
        }
        if create && closest.as_ref().is_none_or(|(dir, _)| dir != cwd) {
            closest = Some((cwd.to_owned(), serde_json::json!({"private":true})));
        }
        Ok(closest.map(|(dir, doc)| Self {
            dir,
            current: String::new(),
            files: BTreeMap::from([(String::new(), doc)]),
        }))
    }

    pub fn members(&self) -> Result<Members> {
        let mut members = Members::new();
        for (path, doc) in &self.files {
            if path.is_empty() {
                continue;
            }
            let name = doc["name"]
                .as_str()
                .with_context(|| format!("Missing workspace name in {path}"))?;
            validate_name(name)?;
            let version = doc["version"].as_str().unwrap_or("0.0.0");
            Version::parse(version)
                .with_context(|| format!("Invalid workspace version for {name}"))?;
            let deps = serde_json::from_value(doc.clone())
                .with_context(|| format!("Invalid dependencies for {name}"))?;
            let member = Member {
                path: path.clone(),
                version: version.into(),
                deps,
            };
            ensure!(
                members.insert(name.into(), member).is_none(),
                "Duplicate workspace name: {name}"
            );
        }
        Ok(members)
    }

    pub fn select(&self, name: Option<&str>, all: bool) -> Result<Vec<String>> {
        let members = self.members()?;
        if all {
            ensure!(!members.is_empty(), "No workspaces found");
            // 对依赖有序遍历，每个工作区至多运行一次，循环依赖按包名打破平局。
            let mut pending: BTreeSet<_> = members.keys().cloned().collect();
            let mut order = Vec::new();
            while !pending.is_empty() {
                let name = pending
                    .iter()
                    .find(|name| {
                        !members[*name]
                            .deps
                            .requirements(false)
                            .keys()
                            .any(|dep| pending.contains(dep))
                    })
                    .unwrap_or_else(|| pending.first().unwrap())
                    .clone();
                pending.remove(&name);
                order.push(members[&name].path.clone());
            }
            return Ok(order);
        }
        if let Some(name) = name {
            if let Some(m) = members.get(name) {
                return Ok(vec![m.path.clone()]);
            }
            let name = name.trim_start_matches("./").trim_end_matches('/');
            if !name.is_empty() && self.files.contains_key(name) {
                return Ok(vec![name.into()]);
            }
            bail!("Unknown workspace: {name}");
        }
        Ok(vec![self.current.clone()])
    }
}

pub fn local(members: &Members, name: &str, spec: &str) -> Result<bool> {
    let explicit = spec.strip_prefix("workspace:");
    let Some(member) = members.get(name) else {
        ensure!(explicit.is_none(), "Missing workspace {name}");
        return Ok(false);
    };
    if matches!(explicit, Some("*" | "^" | "~")) {
        return Ok(true);
    }
    let version = Version::parse(&member.version)?;
    let matches = Range::parse(explicit.unwrap_or(spec)).is_ok_and(|r| r.satisfies(&version));
    ensure!(
        matches || explicit.is_none(),
        "Workspace {name}@{} does not satisfy {spec}",
        member.version
    );
    Ok(matches)
}
