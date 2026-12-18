import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const CLIENT_VERSION = "0.1.2";

const GITHUB_HOST = "github.com";
const RAW_GITHUB_HOST = "raw.githubusercontent.com";

export interface PackageAssetEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface ThreeRTPackageManifest {
  format: "threert/1";
  id: string;
  name: string;
  version: string;
  hash: string;
  entry: string;
  module?: string;
  web?: string;
  minClient: string;
  assets: PackageAssetEntry[];
}

export type ThreeRTRendererKind = "webgpu" | "hybrid";

export interface HybridRayTracingOptions {
  quality?: string;
  effects?: string;
  raySampling?: string;
  denoiser?: string;
  upscaler?: string;
  renderScale?: number;
  reflectionMode?: string;
  reflectionSamples?: number;
  reflectionBounces?: number;
  maxTransparentLayers?: number;
  maxTransmissionCrossings?: number;
  ambientOcclusion?: boolean;
  reflections?: boolean;
  globalIllumination?: boolean;
  [key: string]: string | number | boolean | undefined;
}

export interface V06PackageFileDigest {
  bytes: number;
  sha256: string;
}

export interface V06ModulePlan {
  sha256: string;
  length?: number;
  edits?: unknown[];
}

/** Upstream ThreeRT 0.6 `files.json` (format 1) package manifest. */
export interface ThreeRTFilesManifest {
  format: 1;
  name: string;
  id?: string;
  version?: string;
  renderer?: ThreeRTRendererKind;
  hybrid?: HybridRayTracingOptions;
  entry: string;
  html?: string;
  resolution?: number;
  modules?: Record<string, V06ModulePlan>;
  files: Record<string, V06PackageFileDigest>;
}

export interface NormalizedPackageManifest {
  schema: "threert/1" | "files/1";
  formatVersion?: 1;
  id?: string;
  name: string;
  version?: string;
  entry: string;
  entrySha256?: string;
  renderer?: ThreeRTRendererKind;
  hybrid?: HybridRayTracingOptions;
  html?: string;
  resolution?: number;
  assets: PackageAssetEntry[];
  files?: Record<string, V06PackageFileDigest>;
  modules?: Record<string, V06ModulePlan>;
}

export interface ProjectConfig {
  id?: string;
  name?: string;
  version?: string;
  entry?: string;
  assetsDir?: string;
  minClient?: string;
}

export interface ParsedPackageUrl {
  scheme: "threert" | "threerts" | "http" | "https";
  transportUrl: string;
  manifestUrl: string;
  host: string;
  basePath: string;
  githubRepo?: string;
}

const VALID_GH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Parses `threert://github.com/<owner>/<repo>`, `threerts://github.com/<owner>/<repo>`,
 * or `https://github.com/<owner>/<repo>` into `"<owner>/<repo>"`, or `null` if not a GitHub repo link.
 */
export function parseGitHubRepoUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim().split("#")[0]!.split("?")[0]!.replace(/\/+$/, "");
  const sepIdx = trimmed.indexOf("://");
  if (sepIdx <= 0) return null;
  const scheme = trimmed.slice(0, sepIdx).toLowerCase();
  if (scheme !== "threert" && scheme !== "threerts" && scheme !== "https" && scheme !== "http") {
    return null;
  }
  let rest = trimmed.slice(sepIdx + 3);
  if (rest.toLowerCase().startsWith("www.")) {
    rest = rest.slice(4);
  }
  if (!rest.toLowerCase().startsWith(`${GITHUB_HOST}/`)) {
    return null;
  }
  const parts = rest.slice(GITHUB_HOST.length + 1).replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!.endsWith(".git") ? parts[1]!.slice(0, -4) : parts[1]!;
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !VALID_GH_SEGMENT.test(owner) ||
    !VALID_GH_SEGMENT.test(repo)
  ) {
    return null;
  }
  return `${owner}/${repo}`;
}

/**
 * Resolves `threert://`, `threerts://`, `http://`, or `https://` package links (including
 * `threert://github.com/<owner>/<repo>` deep links and v0.6 `files.json` URLs) into concrete HTTP(S) transport and
 * manifest URLs.
 */
export function parsePackageUrl(rawUrl: string): ParsedPackageUrl {
  const trimmed = rawUrl.trim();
  const sepIdx = trimmed.indexOf("://");
  const rawScheme = sepIdx > 0 ? trimmed.slice(0, sepIdx).toLowerCase() : "";

  let scheme: ParsedPackageUrl["scheme"];
  let rest: string;
  if (rawScheme === "threert") {
    scheme = "threert";
    rest = trimmed.slice(sepIdx + 3);
  } else if (rawScheme === "threerts") {
    scheme = "threerts";
    rest = trimmed.slice(sepIdx + 3);
  } else if (rawScheme === "https") {
    scheme = "https";
    rest = trimmed.slice(sepIdx + 3);
  } else if (rawScheme === "http") {
    scheme = "http";
    rest = trimmed.slice(sepIdx + 3);
  } else {
    throw new Error(`Unsupported package URL "${rawUrl}": expected threert, threerts, https, or http scheme`);
  }

  const ghRepo = parseGitHubRepoUrl(trimmed);
  if (ghRepo) {
    const transportUrl = `${"https"}://${RAW_GITHUB_HOST}/${ghRepo}/HEAD/`;
    const manifestUrl = `${transportUrl}threert.json`;
    return {
      scheme,
      transportUrl,
      manifestUrl,
      host: GITHUB_HOST,
      basePath: `/${ghRepo}/`,
      githubRepo: ghRepo,
    };
  }

  const hostProbe = rest.replace(/^www\./i, "").toLowerCase();
  if ((scheme === "threert" || scheme === "threerts") && (hostProbe === GITHUB_HOST || hostProbe.startsWith(`${GITHUB_HOST}/`))) {
    throw new Error(`Invalid GitHub project URL "${rawUrl}": expected ${scheme}://${GITHUB_HOST}/<owner>/<repo>`);
  }

  const httpProto = scheme === "threerts" || scheme === "https" ? "https" : "http";
  const u = new URL(`${httpProto}://${rest}`);
  let pathname = u.pathname;
  let manifestName = "threert.json";
  if (pathname.endsWith("/threert.json")) {
    pathname = pathname.slice(0, -"/threert.json".length) || "/";
    manifestName = "threert.json";
  } else if (pathname.endsWith("/files.json")) {
    pathname = pathname.slice(0, -"/files.json".length) || "/";
    manifestName = "files.json";
  }
  if (!pathname.endsWith("/")) pathname += "/";
  const transportUrl = `${u.protocol}//${u.host}${pathname}`;
  const manifestUrl = `${transportUrl}${manifestName}`;
  return { scheme, transportUrl, manifestUrl, host: u.host, basePath: pathname };
}

/**
 * Validates and normalizes either a legacy `threert/1` (`threert.json` with `assets[]`) manifest or an upstream
 * ThreeRT 0.6 `files.json` (format `1` with `renderer`, `hybrid`, `html`, `resolution`, `files`) manifest.
 */
export function parsePackageManifest(raw: unknown): NormalizedPackageManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Package manifest must be a JSON object");
  }
  const m = raw as Record<string, unknown>;

  if (typeof m.format === "number") {
    if (m.format !== 1) {
      throw new Error(`Unsupported files.json format ${m.format}: expected 1`);
    }
    const name = typeof m.name === "string" && m.name.trim() ? m.name : typeof m.id === "string" ? m.id : "";
    if (!name.trim()) {
      throw new Error("files.json name must not be empty");
    }
    let renderer: ThreeRTRendererKind = "webgpu";
    if (m.renderer !== undefined) {
      if (m.renderer !== "webgpu" && m.renderer !== "hybrid") {
        throw new Error(`Unsupported files.json renderer "${String(m.renderer)}": expected "webgpu" or "hybrid"`);
      }
      renderer = m.renderer;
    }
    let hybrid: HybridRayTracingOptions | undefined;
    if (m.hybrid !== undefined && m.hybrid !== null) {
      if (typeof m.hybrid !== "object" || Array.isArray(m.hybrid)) {
        throw new Error("files.json hybrid must be an object");
      }
      if (renderer !== "hybrid") {
        throw new Error('files.json hybrid options require renderer "hybrid"');
      }
      hybrid = m.hybrid as HybridRayTracingOptions;
    }
    const entry = typeof m.entry === "string" && m.entry.trim() ? m.entry : "game.js";
    if (!m.files || typeof m.files !== "object" || Array.isArray(m.files)) {
      throw new Error("files.json format 1 requires a files map");
    }
    const files: Record<string, V06PackageFileDigest> = {};
    for (const [relPath, info] of Object.entries(m.files as Record<string, unknown>)) {
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        throw new Error(`files.json entry "${relPath}" must be { bytes, sha256 }`);
      }
      const rec = info as Record<string, unknown>;
      if (typeof rec.bytes !== "number" || rec.bytes < 0 || typeof rec.sha256 !== "string" || !rec.sha256) {
        throw new Error(`files.json entry "${relPath}" requires valid bytes and sha256`);
      }
      files[relPath] = { bytes: rec.bytes, sha256: rec.sha256 };
    }
    const modules =
      m.modules && typeof m.modules === "object" && !Array.isArray(m.modules)
        ? (m.modules as Record<string, V06ModulePlan>)
        : undefined;
    const cleanEntry = entry.replace(/^\.?\//, "");
    const entrySha256 = files[cleanEntry]?.sha256 ?? files[entry]?.sha256 ?? modules?.[cleanEntry]?.sha256 ?? modules?.[entry]?.sha256;
    const assets: PackageAssetEntry[] = Object.entries(files)
      .filter(([p]) => p.replace(/^\.?\//, "") !== cleanEntry)
      .map(([p, f]) => ({ path: p, size: f.bytes, sha256: f.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path));

    return {
      schema: "files/1",
      formatVersion: 1,
      id: typeof m.id === "string" ? m.id : undefined,
      name,
      version: typeof m.version === "string" ? m.version : undefined,
      entry,
      entrySha256,
      renderer,
      hybrid,
      html: typeof m.html === "string" ? m.html : undefined,
      resolution: typeof m.resolution === "number" ? m.resolution : undefined,
      assets,
      files,
      modules,
    };
  }

  const schemaTag = typeof m.format === "string" ? m.format : typeof m.schema === "string" ? m.schema : "";
  if (schemaTag !== "threert/1") {
    throw new Error(`Unsupported package manifest format "${schemaTag}": expected "threert/1" or files.json format 1`);
  }
  if (typeof m.name !== "string" || !m.name.trim()) {
    throw new Error("threert/1 manifest name must not be empty");
  }
  const entry = typeof m.entry === "string" && m.entry.trim() ? m.entry : "game.js";
  const entrySha256 =
    typeof m.hash === "string" ? m.hash : typeof m.entrySha256 === "string" ? m.entrySha256 : undefined;
  const rawAssets = Array.isArray(m.assets) ? m.assets : [];
  const assets: PackageAssetEntry[] = rawAssets.map((item) => {
    const rec = (item ?? {}) as Record<string, unknown>;
    const path = typeof rec.path === "string" ? rec.path : "";
    if (!path) throw new Error("threert/1 asset entry requires path");
    const size = typeof rec.size === "number" ? rec.size : typeof rec.bytes === "number" ? rec.bytes : 0;
    const sha256 = typeof rec.sha256 === "string" ? rec.sha256 : "";
    return { path, size, sha256 };
  });

  return {
    schema: "threert/1",
    id: typeof m.id === "string" ? m.id : undefined,
    name: m.name,
    version: typeof m.version === "string" ? m.version : undefined,
    entry,
    entrySha256,
    assets,
  };
}

export function slugifyId(input: string): string {
  const clean = input
    .toLowerCase()
    .replace(/(\.game)?\.[jt]s$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "threert-game";
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Discovers the game/scene entry file in a directory or validates an explicit entry path. */
export function discoverEntry(target?: string, cwd = process.cwd()): { entry: string; projectDir: string; config: ProjectConfig } {
  const base = target ? resolve(cwd, target) : cwd;
  if (existsSync(base) && statSync(base).isFile()) {
    const projectDir = findProjectRoot(dirname(base));
    return { entry: base, projectDir, config: readProjectConfig(projectDir) };
  }
  const projectDir = existsSync(base) && statSync(base).isDirectory() ? base : cwd;
  const config = readProjectConfig(projectDir);
  const candidates = [
    config.entry,
    "game.ts",
    "src/game.ts",
    `${basename(projectDir)}.game.ts`,
    "scene.ts",
    "src/index.ts",
    "index.ts",
  ].filter((c): c is string => Boolean(c));

  for (const rel of candidates) {
    const full = resolve(projectDir, rel);
    if (existsSync(full) && statSync(full).isFile()) {
      return { entry: full, projectDir, config };
    }
  }
  if (existsSync(projectDir) && statSync(projectDir).isDirectory()) {
    const gameFile = readdirSync(projectDir).find((f) => f.endsWith(".game.ts") || f.endsWith(".ts"));
    if (gameFile) return { entry: resolve(projectDir, gameFile), projectDir, config };
  }
  throw new Error(`No ThreeRT entry file found in ${projectDir} (expected game.ts, *.game.ts, or threert.config.json "entry")`);
}

function findProjectRoot(startDir: string): string {
  let cur = resolve(startDir);
  for (let depth = 0; depth < 4; depth++) {
    if (existsSync(join(cur, "threert.config.json")) || existsSync(join(cur, "package.json"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return startDir;
}

export function readProjectConfig(projectDir: string): ProjectConfig {
  const cfgFile = join(projectDir, "threert.config.json");
  const pkgFile = join(projectDir, "package.json");
  const cfg: ProjectConfig = existsSync(cfgFile) ? (JSON.parse(readFileSync(cfgFile, "utf8")) as ProjectConfig) : {};
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { name?: string; version?: string };
      cfg.id ??= pkg.name ? slugifyId(pkg.name) : undefined;
      cfg.version ??= pkg.version;
    } catch {
      // Ignore malformed package.json when reading defaults
    }
  }
  return cfg;
}

/**
 * Repairs stale `@threert/*` `compilerOptions.paths` entries in a standalone game project's `tsconfig.json` when the
 * ThreeRT SDK / macOS app location has moved.
 */
export function repairTsconfigPaths(projectDir: string, sdkRoot = REPO_ROOT): boolean {
  const tsconfigPath = join(projectDir, "tsconfig.json");
  if (!existsSync(tsconfigPath) || resolve(projectDir) === resolve(sdkRoot)) return false;
  let parsed: { compilerOptions?: { paths?: Record<string, string[]> } };
  try {
    parsed = JSON.parse(readFileSync(tsconfigPath, "utf8")) as { compilerOptions?: { paths?: Record<string, string[]> } };
  } catch {
    return false;
  }
  const paths = parsed.compilerOptions?.paths;
  if (!paths) return false;
  const expected: Record<string, string> = {
    "@threert/scene": relative(projectDir, join(sdkRoot, "packages/scene/src/index.ts")).replace(/\\/g, "/"),
    "@threert/gameplay": relative(projectDir, join(sdkRoot, "packages/gameplay/src/index.ts")).replace(/\\/g, "/"),
    "@threert/voxel": relative(projectDir, join(sdkRoot, "packages/voxel/src/index.ts")).replace(/\\/g, "/"),
    "@threert/three": relative(projectDir, join(sdkRoot, "packages/three/src/index.ts")).replace(/\\/g, "/"),
  };
  let changed = false;
  for (const [pkg, relTarget] of Object.entries(expected)) {
    const normalizedRel = relTarget.startsWith(".") ? relTarget : `./${relTarget}`;
    const cur = paths[pkg]?.[0];
    if (!cur) continue;
    const curAbs = resolve(projectDir, cur);
    if (!existsSync(curAbs) && cur !== normalizedRel) {
      paths[pkg] = [normalizedRel];
      changed = true;
    }
  }
  if (changed) {
    writeFileSync(tsconfigPath, JSON.stringify(parsed, null, 2) + "\n");
  }
  return changed;
}

/** Collects package asset files under `assetsDir` (if present) with byte sizes and SHA-256 hashes. */
export function collectAssets(assetsRoot: string, prefix = "assets"): PackageAssetEntry[] {
  if (!existsSync(assetsRoot) || !statSync(assetsRoot).isDirectory()) return [];
  const entries: PackageAssetEntry[] = [];
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith(".")) continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) {
        const bytes = readFileSync(full);
        const rel = `${prefix}/${relative(assetsRoot, full).replace(/\\/g, "/")}`;
        entries.push({ path: rel, size: bytes.length, sha256: sha256Hex(bytes) });
      }
    }
  };
  walk(assetsRoot);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export function detectLanIp(): string | null {
  const nets = networkInterfaces();
  const order = ["en0", "en1", "eth0", "wlan0", ...Object.keys(nets)];
  for (const name of order) {
    for (const addr of nets[name] ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return null;
}

interface QrInstance {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}
type QrFactory = (typeNumber: number, errorCorrectionLevel: "L" | "M" | "Q" | "H") => QrInstance;

const require = createRequire(import.meta.url);

/** Renders a compact Unicode half-block terminal QR code from `url` using `qrcode-generator`. */
export function renderAsciiQr(url: string): string {
  const qrcode = require("qrcode-generator") as QrFactory;
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  const pad = 2;
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  const lines: string[] = [];
  for (let r = -pad; r < n + pad; r += 2) {
    let line = "  ";
    for (let c = -pad; c < n + pad; c++) {
      const top = dark(r, c);
      const bot = dark(r + 1, c);
      line += top && bot ? "█" : top ? "▀" : bot ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

export function mimeTypeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".bin": "application/octet-stream",
    ".hdr": "application/octet-stream",
    ".ktx2": "image/ktx2",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
  };
  return map[ext] ?? "application/octet-stream";
}
