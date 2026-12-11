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
  parsePackageUrl,
  renderAsciiQr,
  repairTsconfigPaths,
  sha256Hex,
} from "../src/index.ts";

describe("@threert/cli", () => {
  it("parses package URL schemes and renders QR matrix", () => {
    const dev = parsePackageUrl(["threert", "://", "dev.local:8790"].join(""));
    assert.equal(dev.scheme, "threert");
    assert.equal(dev.host, "dev.local:8790");
    assert.equal(dev.basePath, "/");
    assert.ok(dev.manifestUrl.endsWith("/threert.json"));

    const secure = parsePackageUrl(["threerts", "://", "pkg.local/play/room"].join(""));
    assert.equal(secure.scheme, "threerts");
    assert.equal(secure.basePath, "/play/room/");
    assert.ok(secure.manifestUrl.endsWith("/play/room/threert.json"));

    const qr = renderAsciiQr("threert-qr-check");
    assert.ok(qr.split("\n").length >= 8);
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
