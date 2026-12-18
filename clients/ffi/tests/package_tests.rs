use std::fs;
use std::path::PathBuf;
use threert_client_ffi::package::{
    load_package_with_cache, parse_github_repo, parse_manifest_str, parse_threert_url, sha256_hex,
    PackageSource,
};

#[test]
fn url_parser_and_local_threert_v1_package_sha256_work() {
    assert_eq!(
        parse_threert_url("showcase/hello").unwrap(),
        PackageSource::LocalDir(PathBuf::from("showcase/hello"))
    );

    let dir = std::env::temp_dir().join(format!("threert-ffi-pkg-v1-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();

    let game_js = "// threert smoke";
    let entry_sha = sha256_hex(game_js.as_bytes());
    let asset_bytes = b"hello-asset";
    let asset_sha = sha256_hex(asset_bytes);

    fs::write(dir.join("game.js"), game_js).unwrap();
    fs::write(dir.join("note.txt"), asset_bytes).unwrap();
    let manifest = serde_json::json!({
        "schema": "threert/1",
        "name": "ffi-smoke",
        "version": "0.1.0",
        "entry": "game.js",
        "entrySha256": entry_sha,
        "assets": [{ "path": "note.txt", "sha256": asset_sha, "bytes": asset_bytes.len() }]
    });
    fs::write(dir.join("threert.json"), manifest.to_string()).unwrap();

    let src = parse_threert_url(dir.to_str().unwrap()).unwrap();
    let pkg = load_package_with_cache(&src, None).unwrap();
    assert_eq!(pkg.manifest.schema, "threert/1");
    assert_eq!(pkg.manifest.name, "ffi-smoke");
    assert_eq!(pkg.game_js_sha256, entry_sha);

    fs::write(dir.join("note.txt"), b"tampered").unwrap();
    assert!(load_package_with_cache(&src, None).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn v06_files_json_format_1_and_hybrid_options_load_and_verify() {
    let dir = std::env::temp_dir().join(format!("threert-ffi-pkg-v06-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("scene")).unwrap();

    let game_js = "// ThreeRT 0.6 hybrid bundle";
    let game_sha = sha256_hex(game_js.as_bytes());
    let html = "<!doctype html><title>EdinburghRT</title>";
    let html_sha = sha256_hex(html.as_bytes());
    let bin_bytes = b"binary-mesh-payload";
    let bin_sha = sha256_hex(bin_bytes);

    fs::write(dir.join("game.js"), game_js).unwrap();
    fs::write(dir.join("index.html"), html).unwrap();
    fs::write(dir.join("scene/streets.bin"), bin_bytes).unwrap();

    let files_json = serde_json::json!({
        "format": 1,
        "name": "EdinburghRT",
        "id": "app.threert.edinburgh",
        "version": "1.0.0",
        "renderer": "hybrid",
        "entry": "game.js",
        "html": "index.html",
        "resolution": 1080,
        "hybrid": {
            "quality": "balanced",
            "effects": "world",
            "raySampling": "sobol",
            "denoiser": "temporal",
            "upscaler": "fsr",
            "renderScale": 0.75,
            "reflectionMode": "hit-reuse",
            "reflectionSamples": 2,
            "reflectionBounces": 3,
            "ambientOcclusion": true,
            "reflections": true,
            "globalIllumination": true
        },
        "modules": {
            "game.js": { "sha256": game_sha, "length": game_js.len(), "edits": [] }
        },
        "files": {
            "game.js": { "bytes": game_js.len(), "sha256": game_sha },
            "index.html": { "bytes": html.len(), "sha256": html_sha },
            "scene/streets.bin": { "bytes": bin_bytes.len(), "sha256": bin_sha }
        }
    });
    let files_path = dir.join("files.json");
    fs::write(&files_path, files_json.to_string()).unwrap();

    let src_file = parse_threert_url(files_path.to_str().unwrap()).unwrap();
    assert_eq!(src_file, PackageSource::LocalDir(dir.clone()));

    let pkg = load_package_with_cache(&src_file, None).unwrap();
    assert_eq!(pkg.manifest.schema, "files/1");
    assert_eq!(pkg.manifest.format_version, Some(1));
    assert_eq!(pkg.manifest.name, "EdinburghRT");
    assert_eq!(pkg.manifest.renderer.as_deref(), Some("hybrid"));
    assert_eq!(pkg.manifest.html.as_deref(), Some("index.html"));
    assert_eq!(pkg.manifest.resolution, Some(1080));
    let hybrid = pkg.manifest.hybrid.as_ref().expect("hybrid options");
    assert_eq!(hybrid.quality.as_deref(), Some("balanced"));
    assert_eq!(hybrid.effects.as_deref(), Some("world"));
    assert_eq!(hybrid.ray_sampling.as_deref(), Some("sobol"));
    assert_eq!(hybrid.denoiser.as_deref(), Some("temporal"));
    assert_eq!(hybrid.upscaler.as_deref(), Some("fsr"));
    assert_eq!(hybrid.render_scale, Some(0.75));
    assert_eq!(hybrid.reflection_mode.as_deref(), Some("hit-reuse"));
    assert_eq!(hybrid.reflection_samples, Some(2));
    assert_eq!(hybrid.reflection_bounces, Some(3));
    assert_eq!(pkg.game_js_sha256, game_sha);
    assert_eq!(pkg.manifest.files.len(), 3);

    fs::write(dir.join("scene/streets.bin"), b"corrupted-mesh-data").unwrap();
    assert!(load_package_with_cache(&src_file, None).is_err());

    let invalid = serde_json::json!({
        "format": 1,
        "name": "Bad",
        "renderer": "webgpu",
        "entry": "game.js",
        "hybrid": { "quality": "balanced" },
        "files": { "game.js": { "bytes": 1, "sha256": game_sha } }
    });
    assert!(parse_manifest_str(&invalid.to_string()).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn github_deep_link_urls_resolve_to_raw_head_threert_json() {
    let gh_host = "github.com";
    let raw_host = "raw.githubusercontent.com";
    let gh_link = format!("{}://{gh_host}/threert/EdinburghRT", "threert");
    let ghs_link = format!("{}://{gh_host}/PocketFlutter/ThreeRT.git/", "threerts");
    let bad_link = format!("{}://{gh_host}/missing-repo-segment", "threert");
    let expected_raw = format!(
        "{}://{raw_host}/threert/EdinburghRT/HEAD/threert.json",
        "https"
    );

    assert_eq!(
        parse_github_repo(&gh_link),
        Some(("threert".to_string(), "EdinburghRT".to_string()))
    );
    assert_eq!(
        parse_github_repo(&ghs_link),
        Some(("PocketFlutter".to_string(), "ThreeRT".to_string()))
    );
    assert_eq!(
        parse_threert_url(&gh_link).unwrap(),
        PackageSource::GitHub {
            owner: "threert".to_string(),
            repo: "EdinburghRT".to_string(),
            manifest_url: expected_raw,
        }
    );
    assert!(parse_threert_url(&bad_link).is_err());
}
