use anyhow::{Result, bail, ensure};
use node_semver::{Range, Version};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub type Deps = BTreeMap<String, String>;

pub fn validate_name(name: &str) -> Result<()> {
    fn part(s: &str) -> bool {
        !s.is_empty()
            && !s.starts_with(['.', '-'])
            && !s.ends_with('.')
            && !matches!(
                s.to_ascii_lowercase().as_str(),
                "node_modules" | "con" | "nul" | "aux" | "prn"
            )
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-~.".contains(&c))
    }
    let valid = match name.strip_prefix('@') {
        Some(scope) => scope
            .split_once('/')
            .is_some_and(|(a, b)| part(a) && part(b)),
        None => part(name),
    };
    ensure!(
        valid && name.len() <= 214,
        "Invalid npm package name: {name:?}"
    );
    Ok(())
}

// 分隔符是包名后的 @，作用域开头的 @ 属于包名。
pub fn split(input: &str) -> Result<(&str, Option<&str>)> {
    let offset = usize::from(input.starts_with('@'));
    let (name, version) = match input[offset..].find('@') {
        Some(n) => (&input[..offset + n], Some(&input[offset + n + 1..])),
        None => (input, None),
    };
    validate_name(name)?;
    ensure!(version != Some(""), "Missing version after {name}@");
    Ok((name, version))
}

pub struct Request<'a> {
    pub name: &'a str,
    pub selector: &'a str,
    pub range: Option<Range>,
}

impl<'a> Request<'a> {
    pub fn new(alias: &'a str, spec: &'a str) -> Result<Self> {
        validate_name(alias)?;
        let (name, selector) = if let Some(other) = spec.strip_prefix("npm:") {
            let (name, selector) = split(other)?;
            (name, selector.unwrap_or("latest"))
        } else {
            (alias, spec.trim())
        };
        let selector = if selector.is_empty() { "*" } else { selector };
        ensure!(
            selector.len() < 2048 && !selector.contains([':', '/', '\\', '@', '\0']),
            "Unsupported npm dependency: {alias}@{spec}"
        );
        let range = match Range::parse(selector) {
            Ok(range) => Some(range),
            Err(_)
                if selector.as_bytes()[0].is_ascii_alphabetic()
                    && selector
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)) =>
            {
                None
            }
            Err(_) => bail!("Invalid npm version or tag: {alias}@{spec}"),
        };
        Ok(Self {
            name,
            selector,
            range,
        })
    }

    pub fn key(&self) -> String {
        format!("{}@{}", self.name, self.selector)
    }

    pub fn accepts(&self, version: &Version) -> bool {
        self.range.as_ref().is_none_or(|r| r.satisfies(version))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Root {
    pub dependencies: Deps,
    pub dev_dependencies: Deps,
    pub optional_dependencies: Deps,
    pub peer_dependencies: Deps,
}

impl Root {
    pub fn requirements(&self, production: bool) -> Deps {
        let mut deps = self.peer_dependencies.clone();
        if !production {
            deps.extend(self.dev_dependencies.clone());
        }
        deps.extend(self.dependencies.clone());
        deps.extend(self.optional_dependencies.clone());
        deps
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub name: String,
    pub version: String,
    pub resolved: String,
    pub integrity: String,
    #[serde(default, skip_serializing_if = "Deps::is_empty")]
    pub dependencies: Deps,
    #[serde(default, skip_serializing_if = "Deps::is_empty")]
    pub optional_dependencies: Deps,
    #[serde(default, skip_serializing_if = "Deps::is_empty")]
    pub peer_dependencies: Deps,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub os: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cpu: Vec<String>,
}

impl Package {
    pub fn id(&self) -> String {
        format!("{}@{}", self.name, self.version)
    }

    pub fn supported(&self) -> bool {
        fn matches(choices: &[String], target: &str) -> bool {
            !choices.iter().any(|s| s.strip_prefix('!') == Some(target))
                && (choices.iter().all(|s| s.starts_with('!'))
                    || choices.iter().any(|s| s == target || s == "any"))
        }
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            os => os,
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            "x86" => "ia32",
            arch => arch,
        };
        matches(&self.os, os) && matches(&self.cpu, arch)
    }

    pub fn requirements(&self) -> Deps {
        let mut deps = self.peer_dependencies.clone();
        deps.extend(self.dependencies.clone());
        deps.extend(self.optional_dependencies.clone());
        deps
    }
}
