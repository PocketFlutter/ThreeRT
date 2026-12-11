import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  REPO_ROOT,
  createHeadlessSession,
  evaluateGameQuery,
  packGame,
  queryDevSession,
  sha256Hex,
  startDevServer,
  type ThreeRTPackageManifest,
} from "../src/index.ts";

function canBindLocalhost(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, "127.0.0.1", () => {
      probe.close(() => resolve(true));
    });
  });
}

describe("@threert/cli e2e showcase & dev RPC", () => {
  it("packs showcase/hello/hello.game.ts into a verified threert/1 manifest with SHA-256", async () => {
    const outDir = join(REPO_ROOT, "out/cli-tests", `hello-pack-${Date.now()}`);
    try {
      const helloEntry = join(REPO_ROOT, "showcase/hello/hello.game.ts");
      const packed = await packGame(helloEntry, { outDir, id: "hello" });

      assert.equal(packed.manifest.format, "threert/1");
      assert.equal(packed.manifest.id, "hello");
      assert.equal(packed.manifest.entry, "game.js");
      assert.equal(packed.manifest.module, "game.mjs");
      assert.equal(packed.manifest.web, "index.html");

      const gameBytes = readFileSync(join(outDir, "game.js"));
      assert.equal(packed.manifest.hash, sha256Hex(gameBytes));
      assert.ok(existsSync(join(outDir, "game.mjs")));
      assert.ok(existsSync(join(outDir, "index.html")));
      assert.ok(existsSync(join(outDir, "web.js")));

      const diskManifest = JSON.parse(readFileSync(join(outDir, "threert.json"), "utf8")) as ThreeRTPackageManifest;
      assert.deepEqual(diskManifest, packed.manifest);

      for (const asset of packed.manifest.assets) {
        const assetBytes = readFileSync(join(outDir, asset.path));
        assert.equal(assetBytes.length, asset.size);
        assert.equal(sha256Hex(assetBytes), asset.sha256);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("serves threert/1 over HTTP via startDevServer and handles RPC queries", async () => {
    const helloEntry = join(REPO_ROOT, "showcase/hello/hello.game.ts");
    if (!(await canBindLocalhost())) {
      // Sandboxed runners without local TCP bind still verify the underlying RPC session evaluator.
      const session = await createHeadlessSession(helloEntry, { typecheck: false });
      const s0 = evaluateGameQuery(session, { kind: "readState" });
      assert.equal(s0.ok, true);
      assert.deepEqual(s0.state, { on: true });
      const s1 = evaluateGameQuery(session, { kind: "scenePick", u: 0.5, v: 0.5 });
      assert.equal(s1.ok, true);
      assert.deepEqual(s1.state, { on: false });
      const shot = evaluateGameQuery(session, { kind: "renderPreview", width: 160, height: 90 });
      assert.equal(shot.ok, true);
      assert.ok(shot.image);
      assert.deepEqual([...shot.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      return;
    }

    const srv = await startDevServer(helloEntry, { port: 0 });
    try {
      assert.ok(srv.port > 0);
      assert.ok(srv.nativeUrl.startsWith("threert://"));
      assert.ok(srv.webUrl.startsWith("http://"));

      const manifestRes = await fetch(`${srv.localUrl}/threert.json`);
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as ThreeRTPackageManifest;
      assert.equal(manifest.format, "threert/1");

      const gameRes = await fetch(`${srv.localUrl}/${manifest.entry}`);
      assert.equal(gameRes.status, 200);
      const gameBuf = Buffer.from(await gameRes.arrayBuffer());
      assert.equal(sha256Hex(gameBuf), manifest.hash);

      const htmlRes = await fetch(`${srv.localUrl}/${manifest.web}`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes("ThreeRT"));

      const s0 = await queryDevSession(srv.port, { kind: "readState" });
      assert.equal(s0.ok, true);
      assert.deepEqual(s0.state, { on: true });

      const s1 = await queryDevSession(srv.port, { kind: "scenePick", u: 0.5, v: 0.5 });
      assert.equal(s1.ok, true);
      assert.deepEqual(s1.state, { on: false });

      const shot = await queryDevSession(srv.port, { kind: "renderPreview", width: 160, height: 90 });
      assert.equal(shot.ok, true);
      assert.ok(shot.image);
      assert.deepEqual([...shot.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    } finally {
      await srv.close();
      rmSync(srv.stageDir, { recursive: true, force: true });
    }
  });
});
