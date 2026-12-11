use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
const MAX_BUNDLE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ASSET_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEntry {
    pub path: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreertManifest {
    pub schema: String,
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub entry_sha256: Option<String>,
    #[serde(default)]
    pub assets: Vec<AssetEntry>,
    #[serde(default)]
    pub events_path: Option<String>,
}

fn default_entry() -> String {
    "game.js".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageSource {
    Remote {
        base_url: String,
        manifest_url: String,
    },
    LocalDir(PathBuf),
}

#[derive(Debug, Clone)]
pub struct LoadedPackage {
    pub source: PackageSource,
    pub manifest: ThreertManifest,
    pub game_js: String,
    pub game_js_sha256: String,
    pub asset_root: PathBuf,
    pub events_url: Option<String>,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn parse_threert_url(raw: &str) -> Result<PackageSource> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("empty package URL");
    }
    if let Some(rest) = trimmed.strip_prefix("threerts://") {
        return normalize_http_source(&format!("https://{rest}"));
    }
    if let Some(rest) = trimmed.strip_prefix("threert://") {
        return normalize_http_source(&format!("http://{rest}"));
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return normalize_http_source(trimmed);
    }
    let path_str = trimmed.strip_prefix("file://").unwrap_or(trimmed);
    let path = PathBuf::from(path_str);
    if path.is_file() && path.file_name().and_then(|n| n.to_str()) == Some("threert.json") {
        let dir = path
            .parent()
            .ok_or_else(|| anyhow!("invalid manifest file path: {}", path.display()))?;
        return Ok(PackageSource::LocalDir(dir.to_path_buf()));
    }
    Ok(PackageSource::LocalDir(path))
}

fn normalize_http_source(http_url: &str) -> Result<PackageSource> {
    let clean = http_url.split('#').next().unwrap_or(http_url);
    let clean = clean.split('?').next().unwrap_or(clean).trim_end_matches('/');
    if clean.ends_with(".json") {
        let base_url = match clean.rsplit_once('/') {
            Some((prefix, _)) => prefix.to_string(),
            None => clean.to_string(),
        };
        Ok(PackageSource::Remote {
            base_url,
            manifest_url: clean.to_string(),
        })
    } else {
        Ok(PackageSource::Remote {
            base_url: clean.to_string(),
            manifest_url: format!("{clean}/threert.json"),
        })
    }
}

fn safe_rel_path(rel: &str) -> Result<PathBuf> {
    let clean = rel.trim_start_matches("./").trim_start_matches('/');
    if clean.is_empty() {
        bail!("empty relative asset path");
    }
    let mut out = PathBuf::new();
    for comp in Path::new(clean).components() {
        match comp {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => bail!("disallowed path component in asset path: {rel}"),
        }
    }
    if out.as_os_str().is_empty() {
        bail!("empty normalized asset path: {rel}");
    }
    Ok(out)
}

fn http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .max_redirects(5)
        .build()
        .into()
}

fn fetch_bytes(agent: &ureq::Agent, url: &str, max_bytes: u64) -> Result<Vec<u8>> {
    let mut resp = agent
        .get(url)
        .call()
        .with_context(|| format!("HTTP GET {url}"))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        bail!("HTTP {status} fetching {url}");
    }
    let mut buf = Vec::new();
    resp.body_mut()
        .with_config()
        .limit(max_bytes)
        .reader()
        .read_to_end(&mut buf)
        .with_context(|| format!("reading response body from {url}"))?;
    Ok(buf)
}

fn join_url(base: &str, rel: &str) -> String {
    let b = base.trim_end_matches('/');
    let r = rel.trim_start_matches('/');
    format!("{b}/{r}")
}

fn cache_dir_for_url(base_url: &str) -> PathBuf {
    let key = &sha256_hex(base_url.as_bytes())[..16];
    std::env::temp_dir().join("threert-client-cache").join(key)
}

pub fn load_package(source: &PackageSource) -> Result<LoadedPackage> {
    load_package_with_cache(source, None)
}

pub fn load_package_with_cache(
    source: &PackageSource,
    cache_override: Option<&Path>,
) -> Result<LoadedPackage> {
    match source {
        PackageSource::LocalDir(dir) => load_local_package(dir),
        PackageSource::Remote {
            base_url,
            manifest_url,
        } => {
            let cache_root = cache_override
                .map(Path::to_path_buf)
                .unwrap_or_else(|| cache_dir_for_url(base_url));
            load_remote_package(base_url, manifest_url, &cache_root)
        }
    }
}

fn validate_manifest(manifest: &ThreertManifest) -> Result<()> {
    if manifest.schema != "threert/1" {
        bail!(
            "unsupported manifest schema {:?}, expected \"threert/1\"",
            manifest.schema
        );
    }
    if manifest.name.trim().is_empty() {
        bail!("manifest.name must not be empty");
    }
    let _ = safe_rel_path(&manifest.entry)?;
    Ok(())
}

fn load_local_package(dir: &Path) -> Result<LoadedPackage> {
    let manifest_path = dir.join("threert.json");
    let raw = fs::read_to_string(&manifest_path)
        .with_context(|| format!("reading {}", manifest_path.display()))?;
    let manifest: ThreertManifest =
        serde_json::from_str(&raw).with_context(|| format!("parsing {}", manifest_path.display()))?;
    validate_manifest(&manifest)?;

    let entry_rel = safe_rel_path(&manifest.entry)?;
    let entry_path = dir.join(&entry_rel);
    let entry_bytes = fs::read(&entry_path)
        .with_context(|| format!("reading entry {}", entry_path.display()))?;
    let actual_sha = sha256_hex(&entry_bytes);
    if let Some(expected) = manifest.entry_sha256.as_deref() {
        if !actual_sha.eq_ignore_ascii_case(expected) {
            bail!(
                "entry SHA-256 mismatch for {}: expected {expected}, got {actual_sha}",
                entry_path.display()
            );
        }
    }
    let game_js = String::from_utf8(entry_bytes)
        .with_context(|| format!("entry {} is not valid UTF-8", entry_path.display()))?;

    for asset in &manifest.assets {
        let rel = safe_rel_path(&asset.path)?;
        let asset_path = dir.join(&rel);
        let bytes = fs::read(&asset_path)
            .with_context(|| format!("reading asset {}", asset_path.display()))?;
        if let Some(expected) = asset.sha256.as_deref() {
            let got = sha256_hex(&bytes);
            if !got.eq_ignore_ascii_case(expected) {
                bail!(
                    "asset SHA-256 mismatch for {}: expected {expected}, got {got}",
                    asset.path
                );
            }
        }
    }

    Ok(LoadedPackage {
        source: PackageSource::LocalDir(dir.to_path_buf()),
        manifest,
        game_js,
        game_js_sha256: actual_sha,
        asset_root: dir.to_path_buf(),
        events_url: None,
    })
}

fn load_remote_package(
    base_url: &str,
    manifest_url: &str,
    cache_root: &Path,
) -> Result<LoadedPackage> {
    fs::create_dir_all(cache_root)
        .with_context(|| format!("creating cache dir {}", cache_root.display()))?;
    let agent = http_agent();
    let manifest_bytes = fetch_bytes(&agent, manifest_url, MAX_MANIFEST_BYTES)?;
    let manifest: ThreertManifest = serde_json::from_slice(&manifest_bytes)
        .with_context(|| format!("parsing manifest from {manifest_url}"))?;
    validate_manifest(&manifest)?;

    // Check hash-addressed game.js cache first when entrySha256 is provided.
    let bundles_dir = cache_root.join(".bundles");
    fs::create_dir_all(&bundles_dir)?;
    let (game_js, game_js_sha256) = if let Some(expected) = manifest.entry_sha256.as_deref() {
        let expected_lower = expected.to_ascii_lowercase();
        let cached_bundle = bundles_dir.join(format!("{expected_lower}.js"));
        if let Ok(cached_bytes) = fs::read(&cached_bundle) {
            if sha256_hex(&cached_bytes) == expected_lower {
                let text = String::from_utf8(cached_bytes)
                    .context("cached game.js is not valid UTF-8")?;
                (text, expected_lower)
            } else {
                fetch_and_cache_entry(&agent, base_url, &manifest.entry, Some(&expected_lower), &bundles_dir)?
            }
        } else {
            fetch_and_cache_entry(&agent, base_url, &manifest.entry, Some(&expected_lower), &bundles_dir)?
        }
    } else {
        fetch_and_cache_entry(&agent, base_url, &manifest.entry, None, &bundles_dir)?
    };

    for asset in &manifest.assets {
        let rel = safe_rel_path(&asset.path)?;
        let dest = cache_root.join(&rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut needs_fetch = true;
        if let (Some(expected), Ok(existing)) = (asset.sha256.as_deref(), fs::read(&dest)) {
            if sha256_hex(&existing).eq_ignore_ascii_case(expected) {
                needs_fetch = false;
            }
        }
        if needs_fetch {
            let asset_url = join_url(base_url, &asset.path);
            let bytes = fetch_bytes(&agent, &asset_url, MAX_ASSET_BYTES)?;
            if let Some(expected) = asset.sha256.as_deref() {
                let got = sha256_hex(&bytes);
                if !got.eq_ignore_ascii_case(expected) {
                    bail!(
                        "asset SHA-256 mismatch for {}: expected {expected}, got {got}",
                        asset.path
                    );
                }
            }
            fs::write(&dest, &bytes)
                .with_context(|| format!("writing cached asset {}", dest.display()))?;
        }
    }

    let events_path = manifest
        .events_path
        .as_deref()
        .unwrap_or("/__threert/events");
    let events_url = Some(join_url(base_url, events_path));

    Ok(LoadedPackage {
        source: PackageSource::Remote {
            base_url: base_url.to_string(),
            manifest_url: manifest_url.to_string(),
        },
        manifest,
        game_js,
        game_js_sha256,
        asset_root: cache_root.to_path_buf(),
        events_url,
    })
}

fn fetch_and_cache_entry(
    agent: &ureq::Agent,
    base_url: &str,
    entry: &str,
    expected_sha256: Option<&str>,
    bundles_dir: &Path,
) -> Result<(String, String)> {
    let entry_url = join_url(base_url, entry);
    let bytes = fetch_bytes(agent, &entry_url, MAX_BUNDLE_BYTES)?;
    let actual_sha = sha256_hex(&bytes);
    if let Some(expected) = expected_sha256 {
        if !actual_sha.eq_ignore_ascii_case(expected) {
            bail!(
                "entry SHA-256 mismatch for {entry_url}: expected {expected}, got {actual_sha}"
            );
        }
    }
    let text = String::from_utf8(bytes.clone())
        .with_context(|| format!("entry {entry_url} is not valid UTF-8"))?;
    let cache_path = bundles_dir.join(format!("{actual_sha}.js"));
    let _ = fs::write(cache_path, &bytes);
    Ok((text, actual_sha))
}

pub fn spawn_sse_listener(
    events_url: String,
    reload_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(5)))
            .timeout_global(None)
            .http_status_as_error(false)
            .build()
            .into();

        while !stop_flag.load(Ordering::Acquire) {
            match agent.get(&events_url).call() {
                Ok(mut resp) if resp.status().as_u16() == 200 => {
                    let reader = BufReader::new(resp.body_mut().as_reader());
                    let mut current_event = String::new();
                    for line in reader.lines() {
                        if stop_flag.load(Ordering::Acquire) {
                            break;
                        }
                        let Ok(line) = line else { break };
                        if line.is_empty() {
                            if current_event == "reload" {
                                reload_flag.store(true, Ordering::Release);
                            }
                            current_event.clear();
                            continue;
                        }
                        if let Some(ev) = line.strip_prefix("event:") {
                            current_event = ev.trim().to_string();
                        } else if line.starts_with("data:") && current_event == "reload" {
                            reload_flag.store(true, Ordering::Release);
                        }
                    }
                }
                _ => {}
            }
            if stop_flag.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(750));
        }
    })
}
