// 锁文件只记录依赖请求和不可变的包信息。安装路径由拓扑和目标平台计算，不信任锁中的路径。
use super::{
    registry::{Missing, Registry},
    spec::{Deps, Package, Request, Root},
    workspace::{Members, local},
};
use anyhow::{Context, Result, bail, ensure};
use node_semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub const LOCK_VERSION: u32 = 1;
const MAX_PACKAGES: usize = 20_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lock {
    pub lockfile_version: u32,
    pub root: Root,
    #[serde(default, skip_serializing_if = "Members::is_empty")]
    pub workspaces: Members,
    pub resolutions: Deps,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub skipped: BTreeSet<String>,
    pub packages: BTreeMap<String, Package>,
}

impl Lock {
    pub fn resolve(
        root: Root,
        workspaces: Members,
        old: Option<&Self>,
        mut added: BTreeMap<String, Package>,
        registry: &mut Registry,
        frozen: bool,
    ) -> Result<Self> {
        if frozen {
            ensure!(
                old.context("--frozen-lockfile requires gelato.lock")?.root == root,
                "package.json differs from gelato.lock (--frozen-lockfile)"
            );
        }
        fn requests(deps: Deps, optional: &Deps) -> impl Iterator<Item = (String, String, bool)> {
            deps.into_iter().map(|(name, spec)| {
                let skip_missing = optional.contains_key(&name);
                (name, spec, skip_missing)
            })
        }
        let mut queue: VecDeque<_> =
            requests(root.requirements(false), &root.optional_dependencies).collect();
        // 开发依赖可以覆盖同名的 peer，生产安装仍然需要 peer 自己的版本约束。
        queue.extend(requests(
            root.requirements(true),
            &root.optional_dependencies,
        ));
        for member in workspaces.values() {
            for production in [false, true] {
                queue.extend(requests(
                    member.deps.requirements(production),
                    &member.deps.optional_dependencies,
                ));
            }
        }
        let mut lock = Self {
            lockfile_version: LOCK_VERSION,
            workspaces,
            root,
            resolutions: Deps::new(),
            skipped: BTreeSet::new(),
            packages: BTreeMap::new(),
        };
        while let Some((alias, spec, optional)) = queue.pop_front() {
            if local(&lock.workspaces, &alias, &spec)? {
                continue;
            }
            let req = Request::new(&alias, &spec)?;
            let key = req.key();
            if lock.resolutions.contains_key(&key) {
                continue;
            }
            if optional
                && !added.contains_key(&key)
                && (lock.skipped.contains(&key)
                    || old.is_some_and(|prev| prev.skipped.contains(&key)))
            {
                lock.skipped.insert(key);
                continue;
            }
            let pinned = old.and_then(|old| {
                old.resolutions
                    .get(&key)
                    .and_then(|id| old.packages.get(id))
            });
            let pkg = if let Some(pkg) = added.remove(&key) {
                pkg
            } else if let Some(pkg) = pinned {
                pkg.clone()
            } else {
                ensure!(!frozen, "Missing {key} in frozen gelato.lock");
                match registry.select(&req) {
                    Ok(pkg) => pkg,
                    Err(err) if optional && err.is::<Missing>() => {
                        lock.skipped.insert(key);
                        continue;
                    }
                    Err(err) => return Err(err).with_context(|| format!("Resolving {key}")),
                }
            };
            ensure!(
                pkg.name == req.name && req.accepts(&Version::parse(&pkg.version)?),
                "Invalid resolution in gelato.lock for {key}"
            );
            let id = pkg.id();
            lock.skipped.remove(&key);
            lock.resolutions.insert(key, id.clone());
            if let Some(prev) = lock.packages.get(&id) {
                ensure!(
                    prev.integrity == pkg.integrity,
                    "Conflicting integrity for {id}"
                );
                continue;
            }
            ensure!(
                lock.packages.len() < MAX_PACKAGES,
                "Dependency graph is too large"
            );
            queue.extend(requests(pkg.requirements(), &pkg.optional_dependencies));
            lock.packages.insert(id, pkg);
        }
        ensure!(
            !frozen || old == Some(&lock),
            "Inconsistent frozen gelato.lock"
        );
        Ok(lock)
    }

    // 先安放所有直接依赖。对每个传递依赖，从引用方逐层向上模拟 Node 的查找顺序。
    // 根目录空闲时提升，有版本冲突时嵌套，已有兼容实例时复用（也终止循环依赖）。
    pub fn layout(&self, production: bool) -> Result<BTreeMap<String, &Package>> {
        let mut tree = BTreeMap::new();
        let mut queue = VecDeque::from([(String::new(), None::<&Package>)]);
        queue.extend(self.workspaces.keys().map(|name| (name.clone(), None)));
        while let Some((parent, owner)) = queue.pop_front() {
            let root = self.workspaces.get(&parent).map_or(&self.root, |m| &m.deps);
            let deps = owner.map_or_else(|| root.requirements(production), Package::requirements);
            for (alias, spec) in deps {
                if local(&self.workspaces, &alias, &spec)? {
                    continue;
                }
                let req = Request::new(&alias, &spec)?;
                let key = req.key();
                if self.skipped.contains(&key) {
                    continue;
                }
                let id = self
                    .resolutions
                    .get(&key)
                    .with_context(|| format!("Missing resolution for {key}"))?;
                let pkg = &self.packages[id];
                let peer = owner.is_some_and(|p| {
                    p.peer_dependencies.contains_key(&alias)
                        && !p.dependencies.contains_key(&alias)
                        && !p.optional_dependencies.contains_key(&alias)
                });
                let optional =
                    owner.map_or(&root.optional_dependencies, |p| &p.optional_dependencies);
                if !pkg.supported() {
                    if optional.contains_key(&alias) {
                        continue;
                    }
                    bail!("Unsupported platform for {id}");
                }
                let dest = if let Some(existing) = visible(&tree, &parent, &alias) {
                    if existing.name == req.name
                        && (existing.id() == *id
                            || (req.range.is_some()
                                && req.accepts(&Version::parse(&existing.version)?)))
                    {
                        continue;
                    }
                    ensure!(
                        !peer,
                        "Unsatisfied peer dependency {alias}@{spec} for {parent} (found {})",
                        existing.id()
                    );
                    format!("{parent}/node_modules/{alias}")
                } else if self.workspaces.contains_key(&alias) {
                    ensure!(
                        !parent.is_empty(),
                        "Root dependency {alias}@{spec} conflicts with a local workspace"
                    );
                    format!("{parent}/node_modules/{alias}")
                } else {
                    alias
                };
                ensure!(
                    tree.len() < MAX_PACKAGES && dest.matches("/node_modules/").count() <= 64,
                    "Dependency tree is too deep or too large at {dest}"
                );
                ensure!(
                    tree.insert(dest.clone(), pkg).is_none(),
                    "Conflicting dependency at {dest}"
                );
                queue.push_back((dest, Some(pkg)));
            }
        }
        Ok(tree)
    }
}

fn visible<'a>(
    tree: &BTreeMap<String, &'a Package>,
    mut parent: &str,
    alias: &str,
) -> Option<&'a Package> {
    while !parent.is_empty() {
        if let Some(pkg) = tree.get(&format!("{parent}/node_modules/{alias}")) {
            return Some(pkg);
        }
        parent = parent.rsplit_once("/node_modules/").map_or("", |(p, _)| p);
    }
    tree.get(alias).copied()
}
