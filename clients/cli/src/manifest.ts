import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const CLIENT_VERSION = "0.1.1";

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
}

/**
 * Resolves `threert://`, `threerts://`, `http://`, or `https://` package links into concrete HTTP(S) base and
 * `threert.json` manifest URLs, matching the native macOS & iOS client loader specification (`site/docs/index.html` §02 & §05).
 */
export function parsePackageUrl(rawUrl: string): ParsedPackageUrl {
  const trimmed = rawUrl.trim();
  let scheme: ParsedPackageUrl["scheme"];
  let normalized: string;
  if (trimmed.startsWith("threert://")) {
    scheme = "threert";
    normalized = "http://" + trimmed.slice("threert://".length);
  } else if (trimmed.startsWith("threerts://")) {
    scheme = "threerts";
    normalized = "https://" + trimmed.slice("threerts://".length);
  } else if (trimmed.startsWith("https://")) {
    scheme = "https";
    normalized = trimmed;
  } else if (trimmed.startsWith("http://")) {
    scheme = "http";
    normalized = trimmed;
  } else {
    throw new Error(`Unsupported package URL "${rawUrl}": expected threert://, threerts://, https://, or http://`);
  }

  const u = new URL(normalized);
  let pathname = u.pathname;
  if (pathname.endsWith("/threert.json")) {
    pathname = pathname.slice(0, -"/threert.json".length) || "/";
  }
  if (!pathname.endsWith("/")) pathname += "/";
  const transportUrl = `${u.protocol}//${u.host}${pathname}`;
  const manifestUrl = `${transportUrl}threert.json`;
  return { scheme, transportUrl, manifestUrl, host: u.host, basePath: pathname };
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
 * ThreeRT SDK / macOS app location has moved (`site/docs/index.html` §04 callout).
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
