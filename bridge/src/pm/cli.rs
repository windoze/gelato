use super::spec::{split, validate_name};
use anyhow::{Context, Result, bail, ensure};
use std::{env, path::PathBuf};

pub const HELP: &str = "Usage: gelato install [--frozen-lockfile] [--production]
       gelato add [-D|--dev|-O|--optional] [-E|--exact] <package[@version]> ...
       gelato remove <package> ...
       gelato update [--latest] [package ...]
       gelato init [--yes] [directory]
       gelato run [-w name | --workspaces] [--if-present] [script] [-- args ...]
       gelato x [--offline] [--no-install] [--package spec] <command> [args ...]
Options:
  --registry URL    npm registry (GELATO_REGISTRY)
  --cache-dir DIR   Global cache root (GELATO_CACHE_DIR)
  --offline         Only use local metadata and verified tarballs
  --frozen-lockfile Require an up-to-date gelato.lock, without rewriting it
  --production      Omit devDependencies from node_modules
  -w, --workspace NAME  Select a workspace by package name or relative path
  --workspaces     Run a script or update dependencies in every member
Install hooks are disabled. Explicit run and x commands execute code.";

#[derive(PartialEq, Eq)]
pub enum Action {
    Add,
    Remove,
    Install,
    Update,
    Help,
}

pub struct Options {
    pub action: Action,
    pub packages: Vec<String>,
    pub section: Option<&'static str>,
    pub exact: bool,
    pub offline: bool,
    pub frozen: bool,
    pub production: bool,
    pub registry: String,
    pub cache: PathBuf,
    pub workspace: Option<String>,
    pub all: bool,
    pub latest: bool,
}

impl Options {
    pub fn parse(input: &str) -> Result<Self> {
        let mut args = input.split('\0');
        let action = match args.next() {
            Some("update") => Action::Update,
            Some("add") => Action::Add,
            Some("install") => Action::Install,
            Some("remove") => Action::Remove,
            _ => bail!("Unknown package command"),
        };
        let mut cache = crate::cache::default_root();
        let mut opts = Self {
            action,
            packages: Vec::new(),
            section: None,
            exact: false,
            offline: false,
            frozen: false,
            production: false,
            cache: PathBuf::new(),
            workspace: None,
            all: false,
            latest: false,
            registry: [
                "GELATO_REGISTRY",
                "npm_config_registry",
                "NPM_CONFIG_REGISTRY",
            ]
            .into_iter()
            .find_map(|key| env::var(key).ok().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "https://registry.npmjs.org/".into()),
        };
        while let Some(arg) = args.next() {
            match arg {
                "-h" | "--help" => {
                    opts.action = Action::Help;
                    return Ok(opts);
                }
                "--latest" => opts.latest = true,
                "--workspaces" => opts.all = true,
                "--workspace" | "-w" => {
                    opts.workspace = Some(args.next().context("Missing workspace")?.into())
                }
                _ if arg.starts_with("--workspace=") => opts.workspace = Some(arg[12..].into()),
                "--offline" => opts.offline = true,
                "--frozen-lockfile" => opts.frozen = true,
                "--production" | "--prod" => opts.production = true,
                "--ignore-scripts" => (),
                "-E" | "--exact" | "--save-exact" => opts.exact = true,
                "-D" | "--dev" | "--save-dev" | "-O" | "--optional" | "--save-optional" => {
                    ensure!(opts.section.is_none(), "Choose one dependency section");
                    opts.section = Some(if matches!(arg, "-D" | "--dev" | "--save-dev") {
                        "devDependencies"
                    } else {
                        "optionalDependencies"
                    });
                }
                "--cache-dir" => {
                    cache = Some(args.next().context("Missing cache directory")?.into())
                }
                "--registry" => opts.registry = args.next().context("Missing registry URL")?.into(),
                _ if arg.starts_with("--registry=") => opts.registry = arg[11..].into(),
                _ if arg.starts_with("--cache-dir=") => cache = Some(arg[12..].into()),
                _ if arg.starts_with('-') => bail!("Unknown package option: {arg}"),
                _ => opts.packages.push(arg.into()),
            }
        }
        if opts.action == Action::Install && !opts.packages.is_empty() {
            opts.action = Action::Add;
        }
        ensure!(
            matches!(opts.action, Action::Install | Action::Update) || !opts.packages.is_empty(),
            "Missing package name"
        );
        ensure!(
            opts.action == Action::Install || !(opts.frozen || opts.production),
            "--frozen-lockfile and --production require install without package names"
        );
        ensure!(
            opts.action == Action::Add || (opts.section.is_none() && !opts.exact),
            "Use --dev, --optional and --exact with add"
        );
        ensure!(
            opts.action == Action::Update || !(opts.latest || opts.all),
            "--latest and --workspaces require update"
        );
        ensure!(
            !opts.all || opts.workspace.is_none(),
            "Choose --workspace or --workspaces"
        );
        for name in &opts.packages {
            if matches!(opts.action, Action::Remove | Action::Update) {
                validate_name(name)?;
            } else {
                split(name)?;
            }
        }
        opts.cache = cache
            .filter(|p| !p.as_os_str().is_empty())
            .context("Set GELATO_CACHE_DIR to a writable cache directory")?
            .join("packages-v1");
        Ok(opts)
    }
}
