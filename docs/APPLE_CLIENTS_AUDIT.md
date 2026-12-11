# ThreeRT Apple Clients & CLI Open-Source Completion Audit

Upstream [`meshy-dev/ThreeRT`](https://github.com/meshy-dev/ThreeRT) open-sourced the core path-tracing renderer (`renderer/`), native WebGPU runtime (`runtime/`, `webgpu/`), console renderer (`console/`), and TypeScript SDK packages (`@threert/scene`, `@threert/gameplay`, `@threert/voxel`, `@threert/three`), while keeping the native macOS client, native iOS client, and bundled `threert` developer CLI closed-source (`README.md`: *"The clients for macOS and iOS are free to use and closed source"*).

This repository (`PocketFlutter/ThreeRT`) completes those missing Apple-platform components under the MIT license and verifies them end-to-end alongside upstream's official CI suite on GitHub Actions.

---

## 1. Upstream Specification Reconstructed from First-Party Docs & Code

From `site/docs/index.html`, `site/download/index.html`, `site/README.md`, `site/tools/build.ts`, `docs/RUNTIME.md`, `tools/bundle-game.ts`, and `packages/gameplay/src/node-host.ts`, the Apple client ecosystem consists of four tightly coupled layers:

### 1.1 `threert` Developer CLI (`clients/cli`)
Previously shipped inside `ThreeRT.app/Contents/Resources/cli` and linked into `/usr/local/bin/threert` or `~/.local/bin/threert` via **Install `threert`** in the macOS library window:

| Command | Specification |
| :--- | :--- |
| `threert create <dir>` | Scaffolds a new ThreeRT project (`package.json`, `tsconfig.json`, `threert.config.json`, interactive `game.ts`, `AGENTS.md`, `CLAUDE.md`) and repairs stale SDK paths in `tsconfig.json`. |
| `threert check [entry]` | Bundles the scene/game with esbuild, repairs `tsconfig.json` if needed, runs `setup()` and 3 deterministic frames headlessly against an inspecting `Engine`, and reports scene counts (objects, meshes, lights, cameras, materials, geometries, textures), handlers, mapped keys, and referenced/missing asset files. |
| `threert dev [entry]` | Starts the live-reload HTTP + SSE/WebSocket dev server (default port `8790`), serves the `threert/1` package (`threert.json`, `game.js`, `game.mjs`, `index.html`, `web.js`, `presets/`, `assets/`), prints `Local`, `iPhone` (`threert://<lan-ip>:<port>`) + terminal QR code, and `Web` (`http://<lan-ip>:<port>/` Three.js fallback), relays client `console.*` logs to the terminal, and auto-opens `ThreeRT.app` on macOS when installed. |
| `threert pack [entry]` | Emits a self-contained static `threert/1` package directory (`dist/`: `threert.json`, `game.js`, `game.mjs`, `index.html`, `web.js`, `presets/`, `assets/` with byte sizes and SHA-256 digests) ready for any static host and `threerts://` / `https://` client playback. |
| `threert shot` / `click` / `key` / `event` / `state` | Terminal control bridge talking to an active `threert dev` / native live session (`/__threert/rpc`) to drive events, inspect committed game state, or capture a settled PNG frame. |

### 1.2 `threert.json` (`format: "threert/1"`) Package Contract
Documented in `site/docs/index.html` §05 and verified by `site/tools/build.ts`:
- `format`: `"threert/1"`
- `id`: lowercase slug (`[a-z0-9-]+`)
- `name`: human-readable title
- `version`: semantic version (`x.y.z`)
- `hash`: SHA-256 hex prefix / digest of `game.js` (content-addressed cache key for native clients)
- `entry`: `"game.js"` (self-contained IIFE bundle calling `installNodeHost(...)`)
- `module`: `"game.mjs"` (ES module entry importing `@threert/scene` and `@threert/gameplay`)
- `web`: `"index.html"` (Three.js browser fallback page loading `web.js`)
- `minClient`: `"0.1.0"`
- `assets`: manifest of package-scoped asset files (`path`, `size`, `sha256`), fetched on demand and verified by native clients

### 1.3 Native Engine Rust FFI & iOS Target Gaps (`clients/ffi`, `renderer/`, `runtime/`)
- **macOS (`aarch64-apple-darwin`)**: `renderer` compiles with `wgpu` Metal backend, Apple `JavaScriptCore` (`renderer/src/jsc_host.rs`), and `MetalFX` (`renderer/src/live/metalfx.rs` + `metalfx.m`).
- **iOS (`aarch64-apple-ios`, `aarch64-apple-ios-sim`)**:
  - `renderer/src/lib.rs` gates `jsc_host` to `target_os = "macos"` and uses `rquickjs` (`QuickJS`, JIT-free, App Store compliant) on non-macOS targets.
  - `renderer/build.rs` and `renderer/src/live/metalfx.rs` currently check `CARGO_CFG_TARGET_OS == "macos"` for Objective-C MetalFX compilation; iOS 17+ supports `MetalFX.framework` on device (`aarch64-apple-ios`) and requires clean simulator target guarding (`aarch64-apple-ios-sim`).
  - `runtime/crates/canvas2d-core/Cargo.toml` gates CoreGraphics/CoreText/ImageIO to `cfg(target_os = "macos")` (falling back cleanly to pure-Rust `tiny-skia` + `cosmic-text` on iOS, or sharing Apple CoreGraphics).
  - `clients/ffi` (`threert-client-ffi`): C-ABI static/cdylib crate exposing lifecycle (`threert_client_create`, `threert_client_resize`, `threert_client_load_bundle`, `threert_client_load_package_url`, `threert_client_frame`, `threert_client_pointer`, `threert_client_key`, `threert_client_event`, `threert_client_hud_json`, `threert_client_state_json`, `threert_client_snapshot_png`, `threert_client_destroy`) over a `CAMetalLayer` pointer (`raw_window_handle::AppKitWindowHandle` / `UiKitWindowHandle` / `CoreAnimationLayer`).

### 1.4 Native macOS Client (`clients/macos` — `ThreeRT.app`)
- Target: macOS 14.0+ (`arm64` Apple Silicon), SwiftPM / Xcode project building `ThreeRT.app`.
- Features:
  - **Library Window**: Discovers running local `threert dev` servers (`127.0.0.1:8790` + Bonjour/LAN probe), lists recent games, renders built-in Showcase cards (`showcase/cases.json`), opens `threert://`, `threerts://`, and `https://` package URLs, and provides **Develop → Install `threert` CLI** (`/usr/local/bin/threert` or `~/.local/bin/threert`).
  - **Metal Path-Tracing Viewport**: `CAMetalLayer`-backed `NSView` driving `threert-client-ffi` at display refresh rate, drag-to-orbit, right-drag + `WASD` fly, scroll/pinch zoom, click-to-play raycast picking, HUD overlay (`@threert/gameplay` `HudState`), live-reload SSE/WS listener, and rendering settings (preset, resolution scale, MetalFX / temporal upscaler).

### 1.5 Native iOS Client (`clients/ios` — `ThreeRT-iOS.app`)
- Target: iOS 17.0+ (`arm64` iPhone & iPad + iOS Simulator `arm64`), SwiftUI + UIKit `CAMetalLayer` host.
- Features:
  - **Home & QR Scanner**: Built-in `AVCaptureSession` QR scanner + `threert://` / `threerts://` custom URL scheme registration (`CFBundleURLTypes`), recent servers/packages, and built-in Showcase scenes.
  - **Touch Viewport**: `CAMetalLayer` `UIView` driving `threert-client-ffi`, 1-finger orbit, 2-finger pan, pinch zoom, single-tap `click` handler dispatch, HUD overlay, and automatic live reload on every `threert dev` save.

---

## 2. Multi-Wave Implementation & CI Verification Roadmap

| Wave | Scope | Deliverables & GitHub Actions Gates |
| :--- | :--- | :--- |
| **W1** | Fork baseline, Apple gap audit, `threert` CLI (`create`, `check`, `dev`, `pack`, RPC control) & CI Apple preflight | `docs/APPLE_CLIENTS_AUDIT.md`, `clients/cli/**`, root `package.json` typecheck/test wiring, `.github/workflows/ci.yml` (`clients-apple` job + official suite trigger on `PocketFlutter/ThreeRT`). |
| **W2** | Rust `clients/ffi` C-ABI engine bridge + iOS (`aarch64-apple-ios`, `aarch64-apple-ios-sim`) & macOS (`aarch64-apple-darwin`) compilation | `clients/ffi/**` (`Cargo.toml`, `include/threert_client.h`, `src/lib.rs`), iOS target fixes in `renderer/` & `runtime/`, Rust FFI headless + package-loader unit tests, GitHub Actions `macos-latest` cross-compile gate for all 3 Apple Rust targets. |
| **W3** | Native macOS client (`clients/macos` — `ThreeRT.app`) — **Completed** | SwiftUI + AppKit `CAMetalLayer` app linked against `libthreert_client_ffi.a`, URL scheme (`threert://`, `threerts://`), Library + local dev discovery + CLI installer + Metal viewport + HUD, `xcodebuild test` gate in GitHub Actions. |
| **W4** | Native iOS client (`clients/ios` — `ThreeRT-iOS.app`) — **Completed** | SwiftUI + UIKit `CAMetalLayer` app for iOS 17+ (device & simulator), QR scanner, URL scheme, multi-touch gestures, live reload, `xcodebuild` iOS Simulator build & test gate in GitHub Actions. |
| **W5** | End-to-end Showcase & CLI -> macOS/iOS integration tests, packaging scripts, and full green GitHub Actions closure — **Completed** | Automated `threert pack` + `threert dev` RPC integration tests (`clients/cli/test/e2e-showcase.test.ts`), Showcase `threert/1` & DMG/app packaging script (`tools/package-apple.ts`), README & docs update, 100% green official + Apple CI jobs on `PocketFlutter/ThreeRT`. |
