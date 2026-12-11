import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { serveWeb } from "../../../tools/lib/web.ts";
import { createHeadlessSession, type LiveVmSession } from "./check.ts";
import { detectLanIp, discoverEntry, mimeTypeFor, renderAsciiQr, REPO_ROOT, type ThreeRTPackageManifest } from "./manifest.ts";
import { packGame } from "./pack.ts";
import { renderSessionSnapshotPng } from "./snapshot.ts";

export interface DevServerOptions {
  cwd?: string;
  sdkRoot?: string;
  port?: number;
  onClientLog?: (entry: { level: string; text: string }) => void;
  onBuild?: (info: { ok: boolean; hash?: string; bytes?: number; ms: number; error?: string }) => void;
}

export type GameSessionQuery =
  | { kind: "readState" }
  | { kind: "dispatchEvent"; type: string; payload?: unknown }
  | { kind: "scenePick"; u: number; v: number; target?: string }
  | { kind: "sceneInput"; symbol: string }
  | { kind: "renderPreview"; outPath?: string; width?: number; height?: number };

export interface GameSessionResult {
  ok: boolean;
  state?: unknown;
  seq?: number;
  writes?: unknown[];
  log?: string[];
  image?: Uint8Array;
  width?: number;
  height?: number;
  error?: string;
}

export interface RunningDevServer {
  port: number;
  lanIp: string;
  localUrl: string;
  webUrl: string;
  nativeUrl: string;
  qrAscii: string;
  stageDir: string;
  manifest: () => ThreeRTPackageManifest;
  readFile: (relPath: string) => { status: number; contentType: string; body: Uint8Array } | null;
  recordClientLog: (level: string, text: string) => void;
  runQuery: (query: GameSessionQuery) => GameSessionResult;
  rebuild: () => Promise<void>;
  close: () => Promise<void>;
}

const activeSessions = new Map<number, RunningDevServer>();

export function evaluateGameQuery(liveSession: LiveVmSession | null, query: GameSessionQuery): GameSessionResult {
  if (!liveSession) return { ok: false, error: "No active game session" };
  const { host } = liveSession;
  switch (query.kind) {
    case "readState": {
      const snap = JSON.parse(host.state()) as { state: unknown; seq: number };
      return { ok: true, state: snap.state, seq: snap.seq };
    }
    case "dispatchEvent": {
      const res = JSON.parse(host.event(query.type, JSON.stringify(query.payload ?? {}), Date.now())) as {
        writes: unknown[];
        log: string[];
        seq: number;
      };
      host.frame(1 / 60, Date.now());
      const snap = JSON.parse(host.state()) as { state: unknown; seq: number };
      return { ok: true, state: snap.state, seq: res.seq, writes: res.writes, log: res.log };
    }
    case "scenePick": {
      const firstMesh = liveSession.report.outline.find((n) => n.kind === "mesh" && n.name !== "floor")?.name ?? "floor";
      const targetName = query.target ?? firstMesh;
      const res = JSON.parse(host.event("click", JSON.stringify({ target: targetName, u: query.u, v: query.v }), Date.now())) as {
        writes: unknown[];
        log: string[];
        seq: number;
      };
      host.frame(1 / 60, Date.now());
      const snap = JSON.parse(host.state()) as { state: unknown; seq: number };
      return { ok: true, state: snap.state, seq: res.seq, writes: res.writes, log: res.log };
    }
    case "sceneInput": {
      const norm = query.symbol.length === 1 ? query.symbol.toUpperCase() : query.symbol;
      const mapped = liveSession.report.keys[norm];
      if (!mapped) {
        host.hostMessages(JSON.stringify([{ t: "input", down: [norm], pressed: [norm] }]), Date.now());
        host.frame(1 / 60, Date.now());
        const snap = JSON.parse(host.state()) as { state: unknown; seq: number };
        return { ok: true, state: snap.state, seq: snap.seq, log: [`input ${norm}`] };
      }
      const res = JSON.parse(host.event(mapped, "{}", Date.now())) as { writes: unknown[]; log: string[]; seq: number };
      host.frame(1 / 60, Date.now());
      const snap = JSON.parse(host.state()) as { state: unknown; seq: number };
      return { ok: true, state: snap.state, seq: res.seq, writes: res.writes, log: res.log };
    }
    case "renderPreview": {
      const w = query.width ?? 320;
      const h = query.height ?? 180;
      host.frame(1 / 60, Date.now());
      const png = renderSessionSnapshotPng(liveSession, w, h);
      if (query.outPath) {
        mkdirSync(dirname(query.outPath), { recursive: true });
        writeFileSync(query.outPath, png);
      }
      return { ok: true, image: png, width: w, height: h };
    }
  }
}

/** Starts the `threert dev` package preview server using `tools/lib/web.ts` `serveWeb`. */
export async function startDevServer(target?: string, options: DevServerOptions = {}): Promise<RunningDevServer> {
  const sdkRoot = resolve(options.sdkRoot ?? REPO_ROOT);
  const { entry, projectDir } = discoverEntry(target, options.cwd);
  const stageDir = join(sdkRoot, "out/dev-stage", String(Date.now()));
  mkdirSync(stageDir, { recursive: true });

  let currentManifest: ThreeRTPackageManifest | null = null;
  let liveSession: LiveVmSession | null = null;

  const buildOnce = async () => {
    const t0 = performance.now();
    try {
      const packed = await packGame(entry, { cwd: projectDir, outDir: stageDir, sdkRoot, liveReload: false });
      const session = await createHeadlessSession(entry, { cwd: projectDir, sdkRoot, typecheck: false });
      currentManifest = packed.manifest;
      liveSession = session;
      options.onBuild?.({ ok: true, hash: packed.manifest.hash, bytes: session.report.bytes, ms: performance.now() - t0 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      options.onBuild?.({ ok: false, ms: performance.now() - t0, error: message });
      if (!currentManifest) throw err;
    }
  };

  await buildOnce();

  const readServedFile = (relPath: string): { status: number; contentType: string; body: Uint8Array } | null => {
    const rel = relPath === "/" || relPath === "" ? "index.html" : relPath.replace(/^\/+/, "");
    for (const root of [stageDir, projectDir, sdkRoot]) {
      const cand = normalize(join(root, rel));
      if (cand.startsWith(root + "/") && existsSync(cand) && statSync(cand).isFile()) {
        return { status: 200, contentType: mimeTypeFor(cand), body: readFileSync(cand) };
      }
    }
    return null;
  };

  const { server, url } = await serveWeb(stageDir, options.port ?? 8790);
  const actualPort = Number(new URL(url).port);
  const lanIp = detectLanIp() ?? "localhost";
  const localUrl = url.replace(/\/$/, "");
  const webUrl = `http://${lanIp}:${actualPort}/`;
  const nativeUrl = `threert://${lanIp}:${actualPort}`;
  const qrAscii = renderAsciiQr(nativeUrl);

  const handle: RunningDevServer = {
    port: actualPort,
    lanIp,
    localUrl,
    webUrl,
    nativeUrl,
    qrAscii,
    stageDir,
    manifest: () => currentManifest!,
    readFile: readServedFile,
    recordClientLog: (level, text) => options.onClientLog?.({ level, text }),
    runQuery: (query) => evaluateGameQuery(liveSession, query),
    rebuild: buildOnce,
    close: async () => {
      activeSessions.delete(actualPort);
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };

  activeSessions.set(actualPort, handle);
  return handle;
}

export async function queryDevSession(port: number, query: GameSessionQuery): Promise<GameSessionResult> {
  const active = activeSessions.get(port);
  if (active) return active.runQuery(query);
  return { ok: false, error: `No active threert dev session on port ${port}` };
}
