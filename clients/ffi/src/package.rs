use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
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
const RAW_GITHUB_HOST: &str = "raw.githubusercontent.com";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ray_sampling: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub denoiser: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upscaler: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_scale: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_samples: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_bounces: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_transparent_layers: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_transmission_crossings: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ambient_occlusion: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflections: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_illumination: Option<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageFileEntry {
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModulePlanEntry {
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub edits: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEntry {
    pub path: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default, alias = "size")]
    pub bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreertManifest {
    /// `"threert/1"` for legacy threert.json packages, `"files/1"` for ThreeRT 0.6 `files.json` (format 1),
    /// or `"threert-project/1"` for GitHub root `threert.json` manifests pointing to a published `package`.
    pub schema: String,
    #[serde(default)]
    pub format_version: Option<u32>,
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub entry_sha256: Option<String>,
    #[serde(default)]
    pub renderer: Option<String>,
    #[serde(default)]
    pub hybrid: Option<HybridOptions>,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub resolution: Option<u32>,
    #[serde(default)]
    pub files: BTreeMap<String, PackageFileEntry>,
    #[serde(default)]
    pub modules: BTreeMap<String, ModulePlanEntry>,
    #[serde(default)]
    pub assets: Vec<AssetEntry>,
    #[serde(default)]
    pub events_path: Option<String>,
    #[serde(default)]
    pub package_url: Option<String>,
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
    GitHub {
        owner: String,
        repo: String,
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

fn is_valid_github_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn strip_supported_scheme(s: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = s.split_once("://")?;
    if scheme.eq_ignore_ascii_case("threert")
        || scheme.eq_ignore_ascii_case("threerts")
        || scheme.eq_ignore_ascii_case("https")
        || scheme.eq_ignore_ascii_case("http")
    {
        Some((scheme, rest))
    } else {
        None
    }
}

/// Parses deep links targeting `github.com/<owner>/<repo>` into `(owner, repo)`.
pub fn parse_github_repo(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let clean = trimmed.split('#').next().unwrap_or(trimmed);
    let clean = clean.split('?').next().unwrap_or(clean).trim_end_matches('/');

    let (_, mut rest) = strip_supported_scheme(clean)?;
    if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("www.") {
        rest = &rest[4..];
    }
    let gh_prefix = "github.com/";
    if rest.len() < gh_prefix.len() || !rest[..gh_prefix.len()].eq_ignore_ascii_case(gh_prefix) {
        return None;
    }
    let path = rest[gh_prefix.len()..].trim_matches('/');
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 2 {
        return None;
    }
    let owner = parts[0];
    let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    if !is_valid_github_segment(owner) || !is_valid_github_segment(repo) {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

pub fn parse_threert_url(raw: &str) -> Result<PackageSource> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("empty package URL");
    }
    if let Some((owner, repo)) = parse_github_repo(trimmed) {
        let manifest_url = format!(
            "{}://{RAW_GITHUB_HOST}/{owner}/{repo}/HEAD/threert.json",
            "https"
        );
        return Ok(PackageSource::GitHub {
            owner,
            repo,
            manifest_url,
        });
    }
    if let Some((scheme, rest)) = strip_supported_scheme(trimmed) {
        let host_check = rest
            .strip_prefix("www.")
            .unwrap_or(rest)
            .to_ascii_lowercase();
        if (scheme.eq_ignore_ascii_case("threert") || scheme.eq_ignore_ascii_case("threerts"))
            && (host_check == "github.com" || host_check.starts_with("github.com/"))
        {
            bail!("invalid GitHub project link: expected github.com/<owner>/<repo>");
        }
        if scheme.eq_ignore_ascii_case("threerts") || scheme.eq_ignore_ascii_case("https") {
            return normalize_http_source(&format!("{}://{rest}", "https"));
        }
        if scheme.eq_ignore_ascii_case("threert") || scheme.eq_ignore_ascii_case("http") {
            return normalize_http_source(&format!("{}://{rest}", "http"));
        }
    }

    let path_str = match trimmed.split_once("://") {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("file") => rest,
        _ => trimmed,
    };
    let path = PathBuf::from(path_str);
    if matches!(
        path.file_name().and_then(|n| n.to_str()),
        Some("threert.json" | "files.json")
    ) && path.is_file()
    {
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

pub fn parse_manifest_str(raw: &str) -> Result<ThreertManifest> {
    let val: serde_json::Value = serde_json::from_str(raw).context("invalid manifest JSON")?;
    let obj = val
        .as_object()
        .ok_or_else(|| anyhow!("manifest JSON must be an object"))?;

    // Case 1: ThreeRT 0.6 `files.json` (`format: 1`).
    if let Some(fmt_num) = obj.get("format").and_then(|v| v.as_u64()) {
        if fmt_num != 1 {
            bail!("unsupported files.json format {fmt_num}, expected 1");
        }
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .or_else(|| obj.get("id").and_then(|v| v.as_str()))
            .unwrap_or("threert-package")
            .to_string();
        if name.trim().is_empty() {
            bail!("files.json name must not be empty");
        }
        let id = obj.get("id").and_then(|v| v.as_str()).map(str::to_string);
        let version = obj
            .get("version")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let renderer = match obj.get("renderer").and_then(|v| v.as_str()) {
            Some(r @ ("webgpu" | "hybrid")) => Some(r.to_string()),
            Some(other) => {
                bail!("unsupported files.json renderer {other:?}, expected \"webgpu\" or \"hybrid\"")
            }
            None => Some("webgpu".to_string()),
        };
        let hybrid: Option<HybridOptions> = match obj.get("hybrid") {
            Some(v) if !v.is_null() => {
                if renderer.as_deref() != Some("hybrid") {
                    bail!("files.json `hybrid` settings require renderer == \"hybrid\"");
                }
                Some(serde_json::from_value(v.clone()).context("invalid files.json hybrid settings")?)
            }
            _ => None,
        };
        let entry = obj
            .get("entry")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(default_entry);
        let _ = safe_rel_path(&entry)?;

        let html = obj.get("html").and_then(|v| v.as_str()).map(str::to_string);
        if let Some(h) = html.as_deref() {
            let _ = safe_rel_path(h)?;
        }
        let resolution = match obj.get("resolution") {
            Some(v) if !v.is_null() => Some(
                v.as_u64()
                    .ok_or_else(|| anyhow!("files.json resolution must be a positive integer"))?
                    as u32,
            ),
            _ => None,
        };
        let files_val = obj
            .get("files")
            .ok_or_else(|| anyhow!("files.json format 1 requires a `files` map"))?;
        let files: BTreeMap<String, PackageFileEntry> =
            serde_json::from_value(files_val.clone()).context("invalid files.json `files` map")?;
        for rel in files.keys() {
            let _ = safe_rel_path(rel)?;
        }
        let modules: BTreeMap<String, ModulePlanEntry> = match obj.get("modules") {
            Some(v) if !v.is_null() => {
                serde_json::from_value(v.clone()).context("invalid files.json `modules` map")?
            }
            _ => BTreeMap::new(),
        };

        let entry_clean = entry.trim_start_matches("./").trim_start_matches('/');
        let entry_sha256 = files
            .get(entry_clean)
            .or_else(|| files.get(&entry))
            .map(|f| f.sha256.clone())
            .or_else(|| {
                modules
                    .get(entry_clean)
                    .or_else(|| modules.get(&entry))
                    .map(|m| m.sha256.clone())
            });

        let assets: Vec<AssetEntry> = files
            .iter()
            .filter(|(path, _)| {
                let p = path.trim_start_matches("./").trim_start_matches('/');
                p != entry_clean
            })
            .map(|(path, info)| AssetEntry {
                path: path.clone(),
                sha256: Some(info.sha256.clone()),
                bytes: Some(info.bytes),
            })
            .collect();

        return Ok(ThreertManifest {
            schema: "files/1".to_string(),
            format_version: Some(1),
            id,
            name,
            version,
            entry,
            entry_sha256,
            renderer,
            hybrid,
            html,
            resolution,
            files,
            modules,
            assets,
            events_path: None,
            package_url: None,
        });
    }

    // Case 2: Legacy `threert/1` package manifest (`schema: "threert/1"` or `format: "threert/1"`).
    let schema_tag = obj
        .get("schema")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("format").and_then(|v| v.as_str()));
    if let Some(tag) = schema_tag {
        if tag != "threert/1" {
            bail!(
                "unsupported manifest schema {tag:?}, expected \"threert/1\" or files.json format 1"
            );
        }
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if name.trim().is_empty() {
            bail!("manifest.name must not be empty");
        }
        let entry = obj
            .get("entry")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(default_entry);
        let _ = safe_rel_path(&entry)?;

        let entry_sha256 = obj
            .get("entrySha256")
            .or_else(|| obj.get("hash"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let assets: Vec<AssetEntry> = match obj.get("assets") {
            Some(v) if v.is_array() => {
                serde_json::from_value(v.clone()).context("invalid threert/1 assets array")?
            }
            _ => Vec::new(),
        };
        for a in &assets {
            let _ = safe_rel_path(&a.path)?;
        }
        return Ok(ThreertManifest {
            schema: "threert/1".to_string(),
            format_version: None,
            id: obj.get("id").and_then(|v| v.as_str()).map(str::to_string),
            name,
            version: obj
                .get("version")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            entry,
            entry_sha256,
            renderer: obj
                .get("renderer")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            hybrid: obj
                .get("hybrid")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .context("invalid hybrid options")?,
            html: obj.get("html").and_then(|v| v.as_str()).map(str::to_string),
            resolution: obj
                .get("resolution")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32),
            files: BTreeMap::new(),
            modules: BTreeMap::new(),
            assets,
            events_path: obj
                .get("eventsPath")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            package_url: obj
                .get("package")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        });
    }

    // Case 3: Upstream v0.6 project `threert.json` (GitHub repo root manifest with `package` URL).
    if let Some(pkg_url) = obj.get("package").and_then(|v| v.as_str()) {
        let has_http = matches!(
            pkg_url.split_once("://"),
            Some((s, _)) if s.eq_ignore_ascii_case("https") || s.eq_ignore_ascii_case("http")
        );
        if !has_http {
            bail!("project threert.json `package` must be an HTTP(S) URL, got {pkg_url:?}");
        }
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("threert-project")
            .to_string();
        if name.trim().is_empty() {
            bail!("manifest.name must not be empty");
        }
        let renderer = match obj.get("renderer").and_then(|v| v.as_str()) {
            Some(r @ ("webgpu" | "hybrid")) => Some(r.to_string()),
            Some(other) => {
                bail!("unsupported project renderer {other:?}, expected \"webgpu\" or \"hybrid\"")
            }
            None => Some("webgpu".to_string()),
        };
        let hybrid: Option<HybridOptions> = match obj.get("hybrid") {
            Some(v) if !v.is_null() => {
                if renderer.as_deref() != Some("hybrid") {
                    bail!("project `hybrid` settings require renderer == \"hybrid\"");
                }
                Some(serde_json::from_value(v.clone()).context("invalid hybrid options")?)
            }
            _ => None,
        };
        return Ok(ThreertManifest {
            schema: "threert-project/1".to_string(),
            format_version: Some(1),
            id: obj.get("id").and_then(|v| v.as_str()).map(str::to_string),
            name,
            version: obj
                .get("version")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            entry: obj
                .get("entry")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(default_entry),
            entry_sha256: None,
            renderer,
            hybrid,
            html: obj.get("html").and_then(|v| v.as_str()).map(str::to_string),
            resolution: obj
                .get("resolution")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32),
            files: BTreeMap::new(),
            modules: BTreeMap::new(),
            assets: Vec::new(),
            events_path: None,
            package_url: Some(pkg_url.to_string()),
        });
    }

    bail!("unsupported manifest JSON: expected `threert/1` (`schema`/`format`) or ThreeRT 0.6 `files.json` (`format: 1`)")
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

fn fetch_bytes_with_status(
    agent: &ureq::Agent,
    url: &str,
    max_bytes: u64,
) -> Result<(u16, Vec<u8>)> {
    let mut resp = agent
        .get(url)
        .call()
        .with_context(|| format!("HTTP GET {url}"))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Ok((status, Vec::new()));
    }
    let mut buf = Vec::new();
    resp.body_mut()
        .with_config()
        .limit(max_bytes)
        .reader()
        .read_to_end(&mut buf)
        .with_context(|| format!("reading response body from {url}"))?;
    Ok((status, buf))
}

fn fetch_bytes(agent: &ureq::Agent, url: &str, max_bytes: u64) -> Result<Vec<u8>> {
    let (status, buf) = fetch_bytes_with_status(agent, url, max_bytes)?;
    if !(200..300).contains(&status) {
        bail!("HTTP {status} fetching {url}");
    }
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
            load_remote_package(source.clone(), base_url, manifest_url, &cache_root)
        }
        PackageSource::GitHub { manifest_url, .. } => {
            let base_url = manifest_url
                .rsplit_once('/')
                .map(|(b, _)| b)
                .unwrap_or(manifest_url.as_str());
            let cache_root = cache_override
                .map(Path::to_path_buf)
                .unwrap_or_else(|| cache_dir_for_url(manifest_url));
            load_remote_package(source.clone(), base_url, manifest_url, &cache_root)
        }
    }
}

fn load_local_package(dir: &Path) -> Result<LoadedPackage> {
    let threert_path = dir.join("threert.json");
    let files_path = dir.join("files.json");

    let (pkg_dir, manifest) = if threert_path.is_file() {
        let raw = fs::read_to_string(&threert_path)
            .with_context(|| format!("reading {}", threert_path.display()))?;
        match parse_manifest_str(&raw) {
            Ok(m) if m.schema == "threert-project/1" => {
                let staged = dir.join(".threert/package/files.json");
                if staged.is_file() {
                    let sraw = fs::read_to_string(&staged)
                        .with_context(|| format!("reading {}", staged.display()))?;
                    (
                        dir.join(".threert/package"),
                        parse_manifest_str(&sraw)
                            .with_context(|| format!("parsing {}", staged.display()))?,
                    )
                } else if files_path.is_file() {
                    let fraw = fs::read_to_string(&files_path)
                        .with_context(|| format!("reading {}", files_path.display()))?;
                    (
                        dir.to_path_buf(),
                        parse_manifest_str(&fraw)
                            .with_context(|| format!("parsing {}", files_path.display()))?,
                    )
                } else {
                    bail!(
                        "{} is a project manifest without a built local package (run `node cli/threert.ts package` first)",
                        threert_path.display()
                    );
                }
            }
            Ok(m) => (dir.to_path_buf(), m),
            Err(e) if files_path.is_file() => {
                let fraw = fs::read_to_string(&files_path)
                    .with_context(|| format!("reading {}", files_path.display()))?;
                (
                    dir.to_path_buf(),
                    parse_manifest_str(&fraw)
                        .with_context(|| format!("parsing {} (after {e})", files_path.display()))?,
                )
            }
            Err(e) => return Err(e.context(format!("parsing {}", threert_path.display()))),
        }
    } else if files_path.is_file() {
        let raw = fs::read_to_string(&files_path)
            .with_context(|| format!("reading {}", files_path.display()))?;
        let m = parse_manifest_str(&raw)
            .with_context(|| format!("parsing {}", files_path.display()))?;
        (dir.to_path_buf(), m)
    } else {
        bail!("no threert.json or files.json found in {}", dir.display());
    };

    let entry_rel = safe_rel_path(&manifest.entry)?;
    let entry_path = pkg_dir.join(&entry_rel);
    let entry_bytes = fs::read(&entry_path)
        .with_context(|| format!("reading entry {}", entry_path.display()))?;
    if let Some(entry_info) = manifest
        .files
        .get(manifest.entry.trim_start_matches("./").trim_start_matches('/'))
        .or_else(|| manifest.files.get(&manifest.entry))
    {
        if entry_bytes.len() as u64 != entry_info.bytes {
            bail!(
                "entry byte size mismatch for {}: expected {}, got {}",
                entry_path.display(),
                entry_info.bytes,
                entry_bytes.len()
            );
        }
    }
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
        let asset_path = pkg_dir.join(&rel);
        let bytes = fs::read(&asset_path)
            .with_context(|| format!("reading asset {}", asset_path.display()))?;
        if let Some(expected_len) = asset.bytes {
            if bytes.len() as u64 != expected_len {
                bail!(
                    "asset byte size mismatch for {}: expected {expected_len}, got {}",
                    asset.path,
                    bytes.len()
                );
            }
        }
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
        asset_root: pkg_dir,
        events_url: None,
    })
}

fn resolve_package_files_url(pkg_url: &str) -> (String, String) {
    let clean = pkg_url.trim_end_matches('/');
    if clean.ends_with(".json") {
        let base = clean
            .rsplit_once('/')
            .map(|(b, _)| b.to_string())
            .unwrap_or_else(|| clean.to_string());
        (base, clean.to_string())
    } else {
        (clean.to_string(), format!("{clean}/files.json"))
    }
}

fn load_remote_package(
    original_source: PackageSource,
    base_url: &str,
    manifest_url: &str,
    cache_root: &Path,
) -> Result<LoadedPackage> {
    fs::create_dir_all(cache_root)
        .with_context(|| format!("creating cache dir {}", cache_root.display()))?;
    let agent = http_agent();

    let (status, manifest_bytes) =
        fetch_bytes_with_status(&agent, manifest_url, MAX_MANIFEST_BYTES)?;
    let (mut active_base_url, manifest_raw) = if (200..300).contains(&status) {
        let text = String::from_utf8(manifest_bytes)
            .with_context(|| format!("manifest at {manifest_url} is not valid UTF-8"))?;
        (base_url.to_string(), text)
    } else if status == 404 && manifest_url.ends_with("/threert.json") {
        let fallback_url = format!("{}/files.json", base_url.trim_end_matches('/'));
        let bytes = fetch_bytes(&agent, &fallback_url, MAX_MANIFEST_BYTES)?;
        let text = String::from_utf8(bytes)
            .with_context(|| format!("manifest at {fallback_url} is not valid UTF-8"))?;
        (base_url.to_string(), text)
    } else {
        bail!("HTTP {status} fetching {manifest_url}");
    };

    let mut manifest = parse_manifest_str(&manifest_raw)
        .with_context(|| format!("parsing manifest from {manifest_url}"))?;

    if manifest.schema == "threert-project/1" {
        let pkg_url = manifest
            .package_url
            .clone()
            .ok_or_else(|| anyhow!("GitHub project manifest has no published `package` URL"))?;
        let (pkg_base, files_url) = resolve_package_files_url(&pkg_url);
        let files_bytes = fetch_bytes(&agent, &files_url, MAX_MANIFEST_BYTES)?;
        let files_raw = String::from_utf8(files_bytes)
            .with_context(|| format!("files.json at {files_url} is not valid UTF-8"))?;
        let mut resolved = parse_manifest_str(&files_raw)
            .with_context(|| format!("parsing package files.json from {files_url}"))?;
        if resolved.name == "threert-package" && !manifest.name.is_empty() {
            resolved.name = manifest.name;
        }
        if resolved.version.is_none() {
            resolved.version = manifest.version;
        }
        resolved.package_url = Some(pkg_url);
        active_base_url = pkg_base;
        manifest = resolved;
    }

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
                fetch_and_cache_entry(
                    &agent,
                    &active_base_url,
                    &manifest.entry,
                    Some(&expected_lower),
                    &bundles_dir,
                )?
            }
        } else {
            fetch_and_cache_entry(
                &agent,
                &active_base_url,
                &manifest.entry,
                Some(&expected_lower),
                &bundles_dir,
            )?
        }
    } else {
        fetch_and_cache_entry(
            &agent,
            &active_base_url,
            &manifest.entry,
            None,
            &bundles_dir,
        )?
    };

    for asset in &manifest.assets {
        let rel = safe_rel_path(&asset.path)?;
        let dest = cache_root.join(&rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut needs_fetch = true;
        if let (Some(expected), Ok(existing)) = (asset.sha256.as_deref(), fs::read(&dest)) {
            let len_ok = asset.bytes.is_none_or(|b| existing.len() as u64 == b);
            if len_ok && sha256_hex(&existing).eq_ignore_ascii_case(expected) {
                needs_fetch = false;
            }
        }
        if needs_fetch {
            let asset_url = join_url(&active_base_url, &asset.path);
            let bytes = fetch_bytes(&agent, &asset_url, MAX_ASSET_BYTES)?;
            if let Some(expected_len) = asset.bytes {
                if bytes.len() as u64 != expected_len {
                    bail!(
                        "asset byte size mismatch for {}: expected {expected_len}, got {}",
                        asset.path,
                        bytes.len()
                    );
                }
            }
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

    let events_url = if manifest.schema == "threert/1" {
        let events_path = manifest
            .events_path
            .as_deref()
            .unwrap_or("/__threert/events");
        Some(join_url(&active_base_url, events_path))
    } else {
        manifest
            .events_path
            .as_deref()
            .map(|p| join_url(&active_base_url, p))
    };

    Ok(LoadedPackage {
        source: original_source,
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
