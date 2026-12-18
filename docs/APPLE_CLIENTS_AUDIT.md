# ThreeRT Apple Clients & CLI Open-Source Completion Audit

Upstream [`meshy-dev/ThreeRT`](https://github.com/meshy-dev/ThreeRT) originally open-sourced the core path-tracing renderer (`renderer/`), native WebGPU runtime (`runtime/`, `webgpu/`), console renderer (`console/`), and TypeScript SDK packages (`@threert/scene`, `@threert/gameplay`, `@threert/voxel`, `@threert/three`), while keeping the native macOS/iOS apps and `threert` CLI closed-source.

`PocketFlutter/ThreeRT` implemented an open-source MIT `LiveCore` path-tracing Apple developer stack under `clients/` (`clients/cli`, `clients/ffi`, `clients/macos`, `clients/ios`) and `tools/package-apple.ts`, and has now synchronized cleanly with upstream `meshy-dev/ThreeRT@d50efbb` and latest `upstream/main` (`7c92cf7`).

---

## 0. Upstream `d50efbb`+ Synchronization Status & Coexistence Boundaries

### 0.1 Synchronized Upstream Capabilities (`d50efbb` .. `7c92cf7`)
- **Three.js r187 Hybrid Ray Tracing**: `@threert/three/hybrid` (`enableHybridRayTracing`, `createHybridPass`, `rayTracingOptions`), `@threert/three/tsl`, `@threert/three/nodes`, and `@threert/three/path` (`PathTracedRenderer`).
- **`wgpu 31` & Shared `gpu/` Workspace**: Unified `gpu/crates/{core,reconstruction,rt-scene}` crates, fused live post/denoiser passes (`layout::FUSED`), volumetric/height fog, MetalFX temporal denoiser & frame interpolator (`gpu/crates/reconstruction/src/metalfx.m` with `TARGET_OS_SIMULATOR` guard), and Mesa Lavapipe Vulkan ray-query CI verification.
- **ThreeRT 0.6 Official Clients & `files.json` (format 1)**: Upstream open-sourced its Three.js r187 WebGPU/Hybrid project packager and player shells (`cli/`, `macos/`, `iphone/`, `windows/`) alongside the `files.json` (`format: 1`) manifest and `threert://github.com/<owner>/<repo>` deep-link specification (`docs/PROJECTS.md`).

### 0.2 Coexistence Boundaries: `clients/` vs. Upstream `cli/`, `macos/`, `iphone/`, `windows/`

Both stacks coexist non-destructively in this repository with distinct runtime targets and zero namespace collisions:

| Layer | Upstream Official ThreeRT 0.6 (`cli/`, `macos/`, `iphone/`, `windows/`) | Fork `LiveCore` Apple Stack (`clients/`, `tools/package-apple.ts`) |
| :--- | :--- | :--- |
| **Primary Engine** | JavaScriptCore + DOM/WebLayer (`WKWebView` / `WebView2`) + Three.js r187 `WebGPURenderer` (`webgpu` / `hybrid` / `raster` via `android/native`) | Rust `threert-render` full path-tracing `LiveCore` + `GameSession` (`JavaScriptCore` on macOS, JIT-free `rquickjs` on iOS) via C-ABI `threert-client-ffi` (`wgpu 31`) |
| **CLI Entry & Workspace** | `cli/` (`@threert/cli`, `node cli/threert.ts` / `npm run cli`): `init`, `dev android\|ios`, `build`, `package` -> `.threert/package/files.json` | `clients/cli/` (`@threert/clients-cli`, `node clients/cli/src/cli.ts` / `npm run clients:cli`): `create`, `dev`, `check`, `pack`, and live session RPC (`state`, `event`, `click`, `key`, `shot`) |
| **Package Formats** | ThreeRT 0.6 `files.json` (`format: 1`, `renderer: "webgpu" \| "hybrid"`, `hybrid`, `html`, `resolution`, `modules`, `files`) + GitHub root `threert.json` (`package` URL) | Dual-format: legacy `threert/1` (`threert.json` with `assets[]`) **and** ThreeRT 0.6 `files.json` (`format: 1`) + GitHub root `threert.json` redirect |
| **Deep Links** | `threert://github.com/<owner>/<repo>` -> `raw.githubusercontent.com/<owner>/<repo>/HEAD/threert.json` | `threert://github.com/<owner>/<repo>`, `threert://<host>:<port>`, `threerts://...`, `http(s)://...`, and local directories / `threert.json` / `files.json` |
| **CI Gates** | `ts`, `renderer`, `lavapipe`, `gpu-*`, `voxel`, `physics`, `wasm`, `web`, `webgpu`, `webgpu-linux`, `windows-client.yml` | `clients-apple` job on `macos-latest` (Node 24, `clients/cli` typecheck + tests, `tools/package-apple.ts --dry-run`, `clients/ffi` on `aarch64-apple-darwin` / `aarch64-apple-ios` / `aarch64-apple-ios-sim`, and `ThreeRT.app` / `ThreeRT-iOS.app` Xcode builds & tests) |

---

## 1. `clients/` Architecture & Dual-Format Specification

### 1.1 Developer CLI (`clients/cli` — `@threert/clients-cli`)

| Command | Specification |
| :--- | :--- |
| `npm run clients:cli -- create <dir>` | Scaffolds a ThreeRT `@threert/scene` + `@threert/gameplay` project (`package.json`, `tsconfig.json`, `threert.config.json`, `game.ts`) and repairs stale SDK paths in `tsconfig.json`. |
| `npm run clients:cli -- check [entry]` | Bundles the scene/game with esbuild, runs `setup()` and 3 deterministic frames headlessly against an inspecting `Engine`, and reports scene counts, handlers, mapped keys, and referenced/missing assets. |
| `npm run clients:cli -- dev [entry]` | Starts the live-reload HTTP + SSE dev server (default port `8790`), serves the `threert/1` package, prints `Local`, `iPhone` (`threert://<lan-ip>:<port>`) + terminal QR code, and `Web` fallback. |
| `npm run clients:cli -- pack [entry]` | Emits a self-contained static `threert/1` package directory (`threert.json`, `game.js`, `game.mjs`, `index.html`, `web.js`, `presets/`, `assets/` with byte sizes and SHA-256 digests). |
| `npm run clients:cli -- shot\|click\|key\|event\|state` | Terminal RPC control bridge talking to an active `dev` session (`/__threert/rpc`) to drive events, inspect state, or capture a PNG preview. |

### 1.2 Dual Package Manifest Contract (`threert/1` + ThreeRT 0.6 `files.json` format `1`)

`clients/ffi/src/package.rs`, `clients/cli/src/manifest.ts`, `clients/macos/Sources/PackageModels.swift`, and `clients/ios/Sources/PackageModels.swift` all validate and normalize both package formats:

1. **Legacy `threert/1` (`threert.json`)**:
   - `schema` / `format`: `"threert/1"`, `name`, `id`, `version`, `entry` (`"game.js"`), `hash` / `entrySha256`, `assets: [{ path, size|bytes, sha256 }]`, `eventsPath`.
2. **Upstream ThreeRT 0.6 `files.json` (`format: 1`)**:
   - `format`: `1`, `name`, `id`, `version`, `renderer`: `"webgpu" | "hybrid"`, `hybrid`: `{ quality, effects, raySampling, denoiser, upscaler, renderScale, reflectionMode, reflectionSamples, reflectionBounces, maxTransparentLayers, maxTransmissionCrossings, ambientOcclusion, reflections, globalIllumination }`, `entry`, `html`, `resolution`, `modules`, and `files: { [path]: { bytes, sha256 } }`.
3. **GitHub Deep Links (`threert://github.com/<owner>/<repo>`)**:
   - Resolves to `https://raw.githubusercontent.com/<owner>/<repo>/HEAD/threert.json` and follows the project's published `package` URL to its `files.json` (format `1`), verifying every downloaded file against its pinned SHA-256 digest.

### 1.3 Shared Rust C-ABI Bridge (`clients/ffi` on `wgpu 31`)
- Linked directly against `threert-render` (`renderer/`) and `wgpu 31` (`gpu/crates/*` + `renderer/third_party/wgpu*`).
- Preserves `#[cfg(all(not(target_arch = "wasm32"), not(target_os = "ios")))] pub mod view;` in `renderer/src/lib.rs` and `TARGET_OS_SIMULATOR` MetalFX guards in `gpu/crates/reconstruction/src/metalfx.m` so `aarch64-apple-darwin`, `aarch64-apple-ios`, and `aarch64-apple-ios-sim` all compile cleanly without mutating `renderer/Cargo.lock`.

### 1.4 Native macOS & iOS Clients (`clients/macos`, `clients/ios`)
- **`clients/macos` (`ThreeRT.app`)**: macOS 14.0+ (`arm64`), SwiftUI + AppKit `CAMetalLayer` viewport over `libthreert_client_ffi.a`, local `dev` server scanner, Showcase launcher, dual-format manifest & `threert://github.com/<owner>/<repo>` URL parser, and CLI wrapper installer.
- **`clients/ios` (`ThreeRT-iOS.app`)**: iOS 17.0+ (`arm64` device & simulator), SwiftUI + UIKit `CAMetalLayer` viewport over `libthreert_client_ffi.a`, QR scanner, multi-touch orbit/pan/zoom/tap gestures, and dual-format manifest & GitHub deep-link support.
