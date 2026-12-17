use super::{
    cli::Options,
    spec::{Deps, Package, Request},
};
use anyhow::{Context, Result, bail, ensure};
use base64::prelude::{BASE64_STANDARD, Engine};
use node_semver::Version;
use serde_json::Value;
use sha2::{Digest, Sha256, Sha384, Sha512};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;

const METADATA_LIMIT: u64 = 64 * 1024 * 1024;
const ARCHIVE_LIMIT: u64 = 128 * 1024 * 1024;

// 只有明确不存在的包或版本可以作为不可用的可选依赖跳过。
// 网络故障、非法元数据和完整性校验失败必须报告。
#[derive(Debug)]
pub struct Missing(String);
impl std::fmt::Display for Missing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Missing {}

fn loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn check_url(url: &Url) -> Result<()> {
    ensure!(
        url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && (url.scheme() == "https" || (url.scheme() == "http" && loopback(url))),
        "Expected an HTTPS registry or tarball URL (HTTP is allowed on loopback)"
    );
    Ok(())
}

fn download(client: &ureq::Agent, mut url: Url, metadata: bool) -> Result<Vec<u8>> {
    for _ in 0..=5 {
        check_url(&url)?;
        let accept = if metadata {
            "application/vnd.npm.install-v1+json, application/json"
        } else {
            "*/*"
        };
        let request = client.get(url.as_str()).header("accept", accept);
        let request = if loopback(&url) {
            request.config().proxy(None).build()
        } else {
            request
        };
        let mut response = request
            .call()
            .with_context(|| format!("Download failed for {}", url.path()))?;
        if response.status().is_redirection() {
            let target = response
                .headers()
                .get("location")
                .context("Redirect without Location")?
                .to_str()?;
            url = url.join(target)?;
            continue;
        }
        if metadata && response.status().as_u16() == 404 {
            bail!(Missing(format!("HTTP 404 for {}", url.path())));
        }
        ensure!(
            response.status().as_u16() == 200,
            "HTTP {} for {}",
            response.status(),
            url.path()
        );
        let limit = if metadata {
            METADATA_LIMIT
        } else {
            ARCHIVE_LIMIT
        };
        return Ok(response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()?);
    }
    bail!("Too many registry redirects")
}

fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("Invalid cache path")?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.persist(path)?;
    Ok(())
}

struct Integrity {
    algorithm: &'static str,
    digest: Vec<u8>,
}

impl Integrity {
    fn parse(sri: &str) -> Result<Self> {
        for (algorithm, size) in [("sha512", 64), ("sha384", 48), ("sha256", 32), ("sha1", 20)] {
            for item in sri.split_whitespace() {
                if let Some((key, hash)) = item.split_once('-')
                    && key == algorithm
                {
                    let digest = BASE64_STANDARD
                        .decode(hash)
                        .context("Invalid integrity encoding")?;
                    ensure!(digest.len() == size, "Invalid {algorithm} integrity length");
                    return Ok(Self { algorithm, digest });
                }
            }
        }
        bail!("Unsupported package integrity hash")
    }

    fn from_dist(dist: &Value) -> Result<String> {
        if let Some(sri) = dist["integrity"].as_str() {
            Self::parse(sri)?;
            return Ok(sri.into());
        }
        let sha = dist["shasum"]
            .as_str()
            .context("Missing dist.integrity and dist.shasum")?;
        ensure!(
            sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid npm shasum"
        );
        let digest = (0..40)
            .step_by(2)
            .map(|n| u8::from_str_radix(&sha[n..n + 2], 16))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(format!("sha1-{}", BASE64_STANDARD.encode(digest)))
    }

    fn matches(&self, data: &[u8]) -> bool {
        match self.algorithm {
            "sha512" => Sha512::digest(data).as_slice() == self.digest,
            "sha384" => Sha384::digest(data).as_slice() == self.digest,
            "sha256" => Sha256::digest(data).as_slice() == self.digest,
            "sha1" => {
                use sha1::Digest;
                sha1::Sha1::digest(data)[..] == self.digest
            }
            _ => false,
        }
    }

    fn key(&self) -> String {
        format!("{}-{}.tgz", self.algorithm, super::hex(&self.digest))
    }
}

pub struct Registry {
    base: Url,
    client: ureq::Agent,
    cache: PathBuf,
    offline: bool,
    metadata: HashMap<String, Value>,
    pub hits: usize,
    pub downloads: usize,
}

impl Registry {
    pub fn new(opts: &Options) -> Result<Self> {
        let base = Url::parse(&format!("{}/", opts.registry.trim_end_matches('/')))
            .context("Invalid registry URL")?;
        check_url(&base)?;
        ensure!(
            base.query().is_none() && base.fragment().is_none(),
            "Unexpected registry query or fragment"
        );
        let client = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(60)))
            .max_redirects(0)
            .http_status_as_error(false)
            .user_agent("gelato/0.1")
            .build()
            .into();
        Ok(Self {
            base,
            client,
            cache: opts.cache.clone(),
            offline: opts.offline,
            metadata: HashMap::new(),
            hits: 0,
            downloads: 0,
        })
    }

    fn metadata(&mut self, name: &str) -> Result<&Value> {
        if !self.metadata.contains_key(name) {
            let url = self.base.join(&name.replace('/', "%2f"))?;
            let key = format!(
                "{}.json",
                super::hex(&Sha256::digest(url.as_str().as_bytes()))
            );
            let path = self.cache.join("metadata").join(key);
            let bytes = if self.offline {
                fs::read(&path)
                    .with_context(|| format!("Offline cache miss for metadata of {name}"))?
            } else {
                download(&self.client, url, true)?
            };
            let data: Value = serde_json::from_slice(&bytes).context("Invalid registry JSON")?;
            ensure!(
                data["versions"].is_object(),
                "Invalid registry metadata for {name}"
            );
            if !self.offline {
                save(&path, &bytes)?;
            }
            self.metadata.insert(name.into(), data);
        }
        Ok(&self.metadata[name])
    }

    pub fn select(&mut self, req: &Request<'_>) -> Result<Package> {
        let data = self.metadata(req.name)?;
        let versions = data["versions"].as_object().unwrap();
        let key = if let Some(range) = &req.range {
            versions
                .keys()
                .filter_map(|s| Some((Version::parse(s).ok()?, s.as_str())))
                .filter(|(v, _)| range.satisfies(v))
                .max()
                .map(|(_, s)| s)
        } else {
            data["dist-tags"][req.selector].as_str()
        }
        .ok_or_else(|| Missing(format!("No matching version for {}", req.key())))?;
        let version = Version::parse(key)?;
        let meta = versions
            .get(key)
            .context("Registry tag points to an unknown version")?;
        let dist = &meta["dist"];
        let mut peer_dependencies: Deps = field(meta, "peerDependencies")?;
        peer_dependencies.retain(|name, _| meta["peerDependenciesMeta"][name]["optional"] != true);
        let pkg = Package {
            name: req.name.into(),
            version: version.to_string(),
            resolved: dist["tarball"]
                .as_str()
                .context("Missing dist.tarball")?
                .into(),
            integrity: Integrity::from_dist(dist)?,
            dependencies: field(meta, "dependencies")?,
            optional_dependencies: field(meta, "optionalDependencies")?,
            peer_dependencies,
            os: field(meta, "os")?,
            cpu: field(meta, "cpu")?,
        };
        check_url(&Url::parse(&pkg.resolved)?)?;
        Ok(pkg)
    }

    pub fn archive(&mut self, pkg: &Package) -> Result<Vec<u8>> {
        let expected = Integrity::parse(&pkg.integrity)?;
        let path = self.cache.join("tarballs").join(expected.key());
        if let Ok(meta) = fs::metadata(&path)
            && meta.len() <= ARCHIVE_LIMIT
        {
            let bytes = fs::read(&path)?;
            if expected.matches(&bytes) {
                self.hits += 1;
                return Ok(bytes);
            }
            ensure!(
                !self.offline,
                "Cached tarball integrity mismatch for {}",
                pkg.id()
            );
        }
        ensure!(!self.offline, "Offline cache miss for {}", pkg.id());
        let bytes = download(&self.client, Url::parse(&pkg.resolved)?, false)?;
        ensure!(
            expected.matches(&bytes),
            "Tarball integrity mismatch for {}",
            pkg.id()
        );
        save(&path, &bytes)?;
        self.downloads += 1;
        Ok(bytes)
    }
}

fn field<T: serde::de::DeserializeOwned + Default>(meta: &Value, key: &str) -> Result<T> {
    if meta[key].is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(meta[key].clone()).with_context(|| format!("Invalid {key}"))
}
