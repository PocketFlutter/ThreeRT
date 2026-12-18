import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import type { NodeHost } from "@threert/gameplay";
import type { Engine as SceneEngine, MaterialDesc, ObjectDesc, SettingsDesc, TextureDesc } from "@threert/scene";
import { discoverEntry, repairTsconfigPaths, REPO_ROOT, sha256Hex } from "./manifest.ts";

export interface CheckOptions {
  cwd?: string;
  sdkRoot?: string;
  frames?: number;
  dt?: number;
  typecheck?: boolean;
  assetRoots?: string[];
  seed?: number;
}

export interface OutlineNode {
  name: string;
  label: string;
  kind: string;
  parent: string | null;
  visible: boolean;
  active: boolean;
}

export interface CheckReport {
  entry: string;
  projectDir: string;
  repairedTsconfig: boolean;
  typechecked: boolean;
  bytes: number;
  hash: string;
  bundleCode: string;
  framesRun: number;
  seed: number;
  counts: {
    objects: number;
    meshes: number;
    models: number;
    instanced: number;
    lights: number;
    cameras: number;
    materials: number;
    geometries: number;
    textures: number;
  };
  handlers: string[];
  worldHandlers: string[];
  keys: Record<string, string>;
  pointer: string | null;
  assetsRead: string[];
  assetsMissing: string[];
  settings: SettingsDesc | null;
  state: unknown;
  seq: number;
  outline: OutlineNode[];
  logs: string[];
}

export interface LiveVmSession {
  host: NodeHost;
  report: CheckReport;
  logs: string[];
  objectsById: Map<number, ObjectDesc>;
  materialsById: Map<number, MaterialDesc>;
  transformsById: Map<number, number[]>;
  settings: () => SettingsDesc | null;
}

/** Bundles `entry` into an in-memory self-contained IIFE script identical to `tools/bundle-game.ts`. */
export async function bundleEntryCode(entryPath: string, sdkRoot = REPO_ROOT): Promise<{ code: string; bytes: number; hash: string }> {
  const absEntry = resolve(entryPath);
  const result = await build({
    stdin: {
      contents: [
        `import mod from ${JSON.stringify(absEntry)};`,
        `import { defineGame, installNodeHost } from "@threert/gameplay";`,
        `installNodeHost(typeof mod === "function" ? defineGame({ state: {}, setup: () => mod(), handlers: {} }) : mod);`,
      ].join("\n"),
      resolveDir: sdkRoot,
      sourcefile: "threert-node-entry.js",
    },
    bundle: true,
    nodePaths: [join(sdkRoot, "node_modules")],
    format: "iife",
    platform: "neutral",
    target: "es2022",
    minifySyntax: true,
    legalComments: "none",
    write: false,
    logLevel: "silent",
  });
  const out = result.outputFiles[0];
  return { code: out.text, bytes: out.contents.length, hash: sha256Hex(out.contents) };
}

/** Bundles `entry` as an ES module keeping `@threert/scene` and `@threert/gameplay` external (`threert.json` `module`). */
export async function bundleModuleCode(entryPath: string, sdkRoot = REPO_ROOT): Promise<string> {
  const absEntry = resolve(entryPath);
  const result = await build({
    entryPoints: [absEntry],
    bundle: true,
    nodePaths: [join(sdkRoot, "node_modules")],
    external: ["@threert/scene", "@threert/gameplay", "@threert/voxel", "@threert/three"],
    format: "esm",
    platform: "neutral",
    target: "es2022",
    minifySyntax: true,
    legalComments: "none",
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

function resolveAssetFile(uri: string, roots: string[]): string | null {
  const clean = uri.replace(/^\/+/, "");
  for (const r of roots) {
    const candidate = resolve(r, clean);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Boots a bundled ThreeRT game inside an isolated VM context backed by an inspecting headless `SceneEngine`, runs
 * `setup()` + `frames` (default 3 frames at 60 Hz), and returns both the live VM session and characterization report.
 */
export async function createHeadlessSession(target?: string, options: CheckOptions = {}): Promise<LiveVmSession> {
  const sdkRoot = resolve(options.sdkRoot ?? REPO_ROOT);
  const { entry, projectDir } = discoverEntry(target, options.cwd);
  const repairedTsconfig = repairTsconfigPaths(projectDir, sdkRoot);

  let typechecked = false;
  const tsconfigFile = join(projectDir, "tsconfig.json");
  if (options.typecheck !== false && existsSync(tsconfigFile) && resolve(projectDir) !== sdkRoot) {
    const tscBin = join(sdkRoot, "node_modules/typescript/bin/tsc");
    if (existsSync(tscBin)) {
      execFileSync(process.execPath, [tscBin, "-p", tsconfigFile, "--noEmit"], {
        cwd: projectDir,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
      typechecked = true;
    }
  }

  const bundled = await bundleEntryCode(entry, sdkRoot);
  const assetRoots = [...new Set([projectDir, sdkRoot, ...(options.assetRoots ?? [])])];
  const assetsRead = new Set<string>();
  const assetsMissing = new Set<string>();
  const recordAsset = (uri?: string) => {
    if (!uri || uri.startsWith("data:") || uri.startsWith("http://") || uri.startsWith("https://")) return;
    assetsRead.add(uri);
    if (!resolveAssetFile(uri, assetRoots)) assetsMissing.add(uri);
  };

  const objectsById = new Map<number, ObjectDesc>();
  const materialsById = new Map<number, MaterialDesc>();
  const geometries = new Set<number>();
  const texturesById = new Map<number, TextureDesc>();
  const transformsById = new Map<number, number[]>();
  let latestSettings: SettingsDesc | null = null;
  const logs: string[] = [];

  const engine: SceneEngine = {
    readAsset(path: string, offset?: number, length?: number): ArrayBuffer {
      recordAsset(path);
      const found = resolveAssetFile(path, assetRoots);
      if (!found) throw new Error(`Missing asset "${path}"`);
      const buf = readFileSync(found);
      const slice = offset === undefined ? buf : buf.subarray(offset, length !== undefined ? offset + length : undefined);
      return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
    },
    preloadModel(uri: string): boolean {
      recordAsset(uri);
      return resolveAssetFile(uri, assetRoots) !== null;
    },
    geometry(id: number) {
      geometries.add(id);
    },
    texture(id: number, desc: TextureDesc) {
      texturesById.set(id, desc);
      recordAsset(desc.uri);
    },
    shader() {},
    particleFunction() {},
    particleProgram() {},
    particlesSpawn() {},
    particleData() {},
    volumeFunction() {},
    postFunction() {},
    physics(op: string) {
      if (op === "contacts" || op === "faults") return "[]";
      if (op === "joint_changes") return "{}";
      return "null";
    },
    gridProgram() {},
    densityGrid() {},
    gridSources() {},
    geometryFunction() {},
    procedural(id: number) {
      geometries.add(id);
    },
    proceduralAsset(id: number, _fn: string, uri: string) {
      geometries.add(id);
      recordAsset(uri);
    },
    material(id: number, desc: MaterialDesc) {
      materialsById.set(id, desc);
    },
    object(id: number, desc: ObjectDesc) {
      objectsById.set(id, desc);
      if (desc.kind === "model") recordAsset(desc.uri);
    },
    transform(id: number, trs: Float32Array) {
      transformsById.set(id, Array.from(trs));
    },
    matrix() {},
    visible() {},
    power() {},
    customData() {},
    sway() {},
    light() {},
    camera() {},
    animation() {},
    instances() {},
    remove(id: number) {
      objectsById.delete(id);
      transformsById.delete(id);
    },
    environment() {},
    settings(desc: SettingsDesc) {
      latestSettings = desc;
    },
  };

  const formatLog = (level: string, args: unknown[]) => {
    logs.push(`[${level}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
  };

  const sandbox: Record<string, unknown> = {
    __engine: engine,
    TextEncoder,
    TextDecoder,
    structuredClone,
    performance,
    Math,
    Date,
    ArrayBuffer,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    DataView,
    console: {
      log: (...a: unknown[]) => formatLog("log", a),
      info: (...a: unknown[]) => formatLog("info", a),
      warn: (...a: unknown[]) => formatLog("warn", a),
      error: (...a: unknown[]) => formatLog("error", a),
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(bundled.code, ctx, { filename: "game.js", timeout: 15_000 });

  const host = sandbox.__threert as NodeHost | undefined;
  if (!host) throw new Error(`Entry "${entry}" did not register a ThreeRT NodeHost`);

  const desc = JSON.parse(host.describe()) as {
    handlers?: string[];
    worldHandlers?: string[];
    keys?: Record<string, string>;
    pointer?: string | null;
  };
  const setupRes = JSON.parse(host.setup("check", options.seed ?? 1)) as { seed: number; objects: number };

  const framesToRun = options.frames ?? 3;
  const dt = options.dt ?? 1 / 60;
  let now = 1000;
  for (let i = 0; i < framesToRun; i++) {
    now += Math.round(dt * 1000);
    host.frame(dt, now);
    host.sync();
  }

  let meshes = 0;
  let models = 0;
  let instanced = 0;
  let lights = 0;
  let cameras = 0;
  for (const o of objectsById.values()) {
    if (o.kind === "mesh" || o.kind === "procedural") meshes++;
    else if (o.kind === "model") models++;
    else if (o.kind === "instanced") instanced++;
    else if (o.kind === "light") lights++;
    else if (o.kind === "camera") cameras++;
  }

  const stateSnap = JSON.parse(host.state()) as { state: unknown; seq: number };
  const outline = JSON.parse(host.outline()) as OutlineNode[];

  const report: CheckReport = {
    entry,
    projectDir,
    repairedTsconfig,
    typechecked,
    bytes: bundled.bytes,
    hash: bundled.hash,
    bundleCode: bundled.code,
    framesRun: framesToRun,
    seed: setupRes.seed,
    counts: {
      objects: objectsById.size,
      meshes,
      models,
      instanced,
      lights,
      cameras,
      materials: materialsById.size,
      geometries: geometries.size,
      textures: texturesById.size,
    },
    handlers: desc.handlers ?? [],
    worldHandlers: desc.worldHandlers ?? [],
    keys: desc.keys ?? {},
    pointer: desc.pointer ?? null,
    assetsRead: [...assetsRead].sort(),
    assetsMissing: [...assetsMissing].sort(),
    settings: latestSettings,
    state: stateSnap.state,
    seq: stateSnap.seq,
    outline,
    logs,
  };

  return {
    host,
    report,
    logs,
    objectsById,
    materialsById,
    transformsById,
    settings: () => latestSettings,
  };
}

/**
 * Implements `threert check [entry]` (`site/docs/index.html` §04): bundles, typechecks, and runs `setup()` + 3 frames
 * without a window, reporting scene objects, lights, materials, handlers, keys, and asset files read/missing.
 */
export async function checkGame(target?: string, options: CheckOptions = {}): Promise<CheckReport> {
  const session = await createHeadlessSession(target, options);
  return session.report;
}

export function formatCheckReport(r: CheckReport): string {
  const lines = [
    `✓ ${r.entry} (${(r.bytes / 1024).toFixed(1)} KiB · sha256:${r.hash.slice(0, 8)}${r.typechecked ? " · tsc ok" : ""})`,
    `  scene     ${r.counts.objects} objects (${r.counts.meshes} meshes, ${r.counts.models} models, ${r.counts.instanced} instanced), ${r.counts.lights} lights, ${r.counts.cameras} cameras`,
    `  resources ${r.counts.materials} materials, ${r.counts.geometries} geometries, ${r.counts.textures} textures · ${r.framesRun} frames ok`,
    `  handlers  ${r.handlers.length ? r.handlers.join(", ") : "(none)"}${Object.keys(r.keys).length ? ` · keys: ${Object.entries(r.keys).map(([k, h]) => `${k}->${h}`).join(", ")}` : ""}`,
    `  assets    ${r.assetsRead.length} referenced${r.assetsMissing.length ? ` (${r.assetsMissing.length} missing: ${r.assetsMissing.join(", ")})` : " (0 missing)"}`,
  ];
  return lines.join("\n");
}
