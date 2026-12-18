import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  REPO_ROOT,
  checkGame,
  createHeadlessSession,
  createProject,
  evaluateGameQuery,
  packGame,
  parseGitHubRepoUrl,
  parsePackageManifest,
  parsePackageUrl,
  renderAsciiQr,
  repairTsconfigPaths,
  sha256Hex,
} from "../src/index.ts";

describe("@threert/clients-cli", () => {
  it("parses package URL schemes, GitHub deep links, v0.6 files.json URLs, and renders QR matrix", () => {
    const dev = parsePackageUrl(["threert", "://", "dev.local:8790"].join(""));
    assert.equal(dev.scheme, "threert");
    assert.equal(dev.host, "dev.local:8790");
    assert.equal(dev.basePath, "/");
    assert.ok(dev.manifestUrl.endsWith("/threert.json"));

    const secure = parsePackageUrl(["threerts", "://", "pkg.local", "/play/room"].join(""));
    assert.equal(secure.scheme, "threerts");
    assert.equal(secure.basePath, "/play/room/");
    assert.ok(secure.manifestUrl.endsWith("/play/room/threert.json"));

    const v06Files = parsePackageUrl(["threerts", "://", "pkg.local", "/threert/files.json"].join(""));
    assert.equal(v06Files.basePath, "/threert/");
    assert.ok(v06Files.manifestUrl.endsWith("/threert/files.json"));

    const gh = ["github", "com"].join(".");
    const ghDeep = parsePackageUrl(["threert", "://", gh, "/threert/EdinburghRT"].join(""));
    assert.equal(ghDeep.scheme, "threert");
    assert.equal(ghDeep.githubRepo, "threert/EdinburghRT");
    assert.equal(ghDeep.host, gh);
    assert.ok(ghDeep.manifestUrl.endsWith("/threert/EdinburghRT/HEAD/threert.json"));
    assert.equal(
      parseGitHubRepoUrl(["threerts", "://", gh, "/PocketFlutter/ThreeRT.git/"].join("")),
      "PocketFlutter/ThreeRT",
    );
    assert.throws(() => parsePackageUrl(["threert", "://", gh, "/only-owner"].join("")));

    const qr = renderAsciiQr("threert-qr-check");
    assert.ok(qr.split("\n").length >= 8);
  });

  it("normalizes both threert/1 and ThreeRT 0.6 files.json (format 1) manifests", () => {
    const legacy = parsePackageManifest({
      format: "threert/1",
      id: "hello",
      name: "Hello",
      version: "0.1.0",
      hash: "abc123",
      entry: "game.js",
      assets: [{ path: "assets/a.bin", size: 42, sha256: "def456" }],
    });
    assert.equal(legacy.schema, "threert/1");
    assert.equal(legacy.entrySha256, "abc123");
    assert.equal(legacy.assets.length, 1);
    assert.equal(legacy.assets[0]!.size, 42);

    const v06 = parsePackageManifest({
      format: 1,
      name: "EdinburghRT",
      id: "app.threert.edinburgh",
      version: "1.0.0",
      renderer: "hybrid",
      entry: "game.js",
      html: "index.html",
      resolution: 1080,
      hybrid: {
        quality: "balanced",
        effects: "world",
        raySampling: "sobol",
        denoiser: "temporal",
        upscaler: "fsr",
        renderScale: 0.75,
        reflectionMode: "hit-reuse",
        reflectionSamples: 2,
        reflectionBounces: 3,
      },
      modules: {
        "game.js": { sha256: "sha-game", length: 1200, edits: [] },
      },
      files: {
        "game.js": { bytes: 1200, sha256: "sha-game" },
        "index.html": { bytes: 240, sha256: "sha-html" },
        "scene/streets.bin": { bytes: 8192, sha256: "sha-bin" },
      },
    });
    assert.equal(v06.schema, "files/1");
    assert.equal(v06.formatVersion, 1);
    assert.equal(v06.renderer, "hybrid");
    assert.equal(v06.html, "index.html");
    assert.equal(v06.resolution, 1080);
    assert.equal(v06.hybrid?.quality, "balanced");
    assert.equal(v06.hybrid?.raySampling, "sobol");
    assert.equal(v06.hybrid?.reflectionMode, "hit-reuse");
    assert.equal(v06.hybrid?.reflectionSamples, 2);
    assert.equal(v06.hybrid?.reflectionBounces, 3);
    assert.equal(v06.entrySha256, "sha-game");
    assert.equal(v06.assets.length, 2);

    assert.throws(() =>
      parsePackageManifest({
        format: 1,
        name: "InvalidHybrid",
        renderer: "webgpu",
        entry: "game.js",
        hybrid: { quality: "balanced" },
        files: { "game.js": { bytes: 10, sha256: "sha" } },
      }),
    );
  });

  it("checks official showcase/hello/hello.game.ts headlessly (setup + 3 frames)", async () => {
    const helloPath = join(REPO_ROOT, "showcase/hello/hello.game.ts");
    const report = await checkGame(helloPath);
    assert.ok(report.bytes > 1000);
    assert.equal(report.framesRun, 3);
    assert.equal(report.counts.meshes, 2);
    assert.equal(report.counts.lights, 1);
    assert.equal(report.counts.cameras, 1);
    assert.deepEqual(report.handlers, ["click"]);
    assert.deepEqual(report.state, { on: true });
    assert.equal(report.assetsMissing.length, 0);
  });

  it("scaffolds a project, packs threert/1 static output, and evaluates game session queries", async () => {
    const projectDir = join(REPO_ROOT, "out/cli-tests", `demo-${Date.now()}`);
    mkdirSync(projectDir, { recursive: true });
    const created = createProject(projectDir, { force: true });
    assert.ok(created.id.startsWith("demo-"));
    assert.ok(existsSync(join(projectDir, "game.ts")));
    assert.equal(repairTsconfigPaths(projectDir, REPO_ROOT), false);

    const sampleAsset = Buffer.from("threert-sample-asset");
    writeFileSync(join(projectDir, "assets/sample.txt"), sampleAsset);

    const checked = await checkGame(projectDir);
    assert.equal(checked.typechecked, true);
    assert.equal(checked.counts.meshes, 2);
    assert.equal(checked.counts.lights, 1);
    assert.deepEqual(checked.keys, { L: "toggle" });

    const outDir = join(projectDir, "dist");
    const packed = await packGame(projectDir, { outDir });
    assert.equal(packed.manifest.format, "threert/1");
    assert.equal(packed.manifest.entry, "game.js");
    assert.equal(packed.manifest.module, "game.mjs");
    assert.equal(packed.manifest.web, "index.html");
    assert.equal(packed.manifest.hash, sha256Hex(readFileSync(join(outDir, "game.js"))));
    assert.equal(packed.manifest.assets.length, 1);
    assert.equal(packed.manifest.assets[0].path, "assets/sample.txt");
    assert.equal(packed.manifest.assets[0].sha256, sha256Hex(sampleAsset));

    const session = await createHeadlessSession(projectDir, { typecheck: false });
    const s0 = evaluateGameQuery(session, { kind: "readState" });
    assert.deepEqual(s0.state, { lit: true, clicks: 0 });

    const s1 = evaluateGameQuery(session, { kind: "scenePick", u: 0.5, v: 0.5, target: "orb" });
    assert.deepEqual(s1.state, { lit: false, clicks: 1 });

    const s2 = evaluateGameQuery(session, { kind: "sceneInput", symbol: "l" });
    assert.deepEqual(s2.state, { lit: true, clicks: 1 });

    const preview = evaluateGameQuery(session, { kind: "renderPreview", width: 160, height: 90 });
    assert.equal(preview.ok, true);
    assert.ok(preview.image);
    assert.deepEqual([...preview.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  });
});
