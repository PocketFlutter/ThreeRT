use std::fs;
use std::path::PathBuf;
use threert_client_ffi::package::{load_package_with_cache, parse_threert_url, sha256_hex, PackageSource};

#[test]
fn url_parser_and_local_package_sha256_work() {
    assert_eq!(
        parse_threert_url("showcase/hello").unwrap(),
        PackageSource::LocalDir(PathBuf::from("showcase/hello"))
    );

    let dir = std::env::temp_dir().join(format!("threert-ffi-pkg-{}", std::process::id()));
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
    assert_eq!(pkg.manifest.name, "ffi-smoke");
    assert_eq!(pkg.game_js_sha256, entry_sha);

    fs::write(dir.join("note.txt"), b"tampered").unwrap();
    assert!(load_package_with_cache(&src, None).is_err());

    let _ = fs::remove_file(dir.join("game.js"));
    let _ = fs::remove_file(dir.join("note.txt"));
    let _ = fs::remove_file(dir.join("threert.json"));
    let _ = fs::remove_dir(&dir);
}
