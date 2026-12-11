import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { bundleEntryCode, bundleModuleCode, checkGame } from "./check.ts";
import {
  CLIENT_VERSION,
  collectAssets,
  discoverEntry,
  REPO_ROOT,
  sha256Hex,
  slugifyId,
  type PackageAssetEntry,
  type ThreeRTPackageManifest,
} from "./manifest.ts";

export interface PackOptions {
  cwd?: string;
  outDir?: string;
  sdkRoot?: string;
  id?: string;
  name?: string;
  version?: string;
  liveReload?: boolean;
}

export interface PackedGame {
  outDir: string;
  manifest: ThreeRTPackageManifest;
  files: string[];
}

/** Generates the browser preview script (`web.js`) hosting `game.js` over Canvas2D/WebGL fallback + optional live reload. */
export function buildWebPreviewJs(options: { liveReload?: boolean } = {}): string {
  return `// ThreeRT Browser Preview Runtime (threert/1 package web host)
(() => {
  const canvas = document.getElementById("view");
  const statusEl = document.getElementById("status");
  const hudEl = document.getElementById("hud");
  const errEl = document.getElementById("error");
  const ctx = canvas.getContext("2d");

  const geometries = new Map();
  const materials = new Map();
  const objects = new Map();
  const transforms = new Map();
  let sky = [0.07, 0.08, 0.11];
  let activeCam = { pos: [0, 1.6, 4.4], fov: 40 };

  const sendLog = (level, args) => {
    if (!${options.liveReload ? "true" : "false"}) return;
    try {
      fetch("/__threert/log", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ level, text: args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") }),
      }).catch(() => {});
    } catch {}
  };
  for (const level of ["log", "info", "warn", "error"]) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { orig(...args); sendLog(level, args); };
  }

  globalThis.__engine = {
    geometry(id, positions, _normals, _uvs, indices) { geometries.set(id, { positions, indices }); },
    texture() {},
    shader() {},
    particleFunction() {},
    particleProgram() {},
    particlesSpawn() {},
    volumeFunction() {},
    postFunction() {},
    physics(op) { return op === "contacts" || op === "faults" ? "[]" : op === "joint_changes" ? "{}" : "null"; },
    gridProgram() {},
    densityGrid() {},
    gridSources() {},
    geometryFunction() {},
    procedural() {},
    proceduralAsset() {},
    material(id, desc) { materials.set(id, desc); },
    object(id, desc) { objects.set(id, desc); },
    transform(id, trs) {
      transforms.set(id, Array.from(trs));
      const o = objects.get(id);
      if (o && o.kind === "camera") activeCam = { pos: [trs[0], trs[1], trs[2]], fov: o.camera?.fov ?? 40 };
    },
    matrix() {},
    visible() {},
    power() {},
    customData() {},
    sway() {},
    light() {},
    camera(id, desc) { if (activeCam) activeCam.fov = desc.fov ?? 40; },
    animation() {},
    instances() {},
    remove(id) { objects.delete(id); transforms.delete(id); },
    environment(desc) {
      if (desc?.sky?.color) sky = desc.sky.color;
      else if (desc?.sky?.type === "atmosphere") sky = [0.16, 0.24, 0.38];
    },
    settings(desc) { if (statusEl) statusEl.textContent = \`\${desc.name} · \${objects.size} objects\`; },
  };

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(320, Math.floor(window.innerWidth * dpr));
    canvas.height = Math.max(200, Math.floor(window.innerHeight * dpr));
  };
  window.addEventListener("resize", resize);
  resize();

  const drawFrame = () => {
    if (!ctx) return;
    const w = canvas.width, h = canvas.height;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, \`rgb(\${Math.round(Math.min(1, sky[0]) * 220)}, \${Math.round(Math.min(1, sky[1]) * 220)}, \${Math.round(Math.min(1, sky[2]) * 235)})\`);
    grad.addColorStop(1, "#0b0d12");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const cx = activeCam.pos[0], cy = activeCam.pos[1], cz = activeCam.pos[2];
    const f = 1 / Math.tan(((activeCam.fov || 40) * Math.PI) / 360);
    const items = [];
    for (const [id, o] of objects) {
      if (o.kind !== "mesh") continue;
      const t = transforms.get(id) || [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
      const dz = cz - t[2];
      if (dz <= 0.1) continue;
      items.push({ id, o, t, dz });
    }
    items.sort((a, b) => b.dz - a.dz);
    for (const { o, t, dz } of items) {
      const m = materials.get(o.material) || { color: [0.8, 0.8, 0.8], emissive: [0, 0, 0], emissiveIntensity: 0 };
      const sx = w * 0.5 + ((t[0] - cx) / dz) * f * (h * 0.5);
      const sy = h * 0.5 - ((t[1] - cy) / dz) * f * (h * 0.5);
      const rad = Math.max(6, (Math.max(t[7], t[8], t[9]) * 0.55 / dz) * f * (h * 0.5));
      const boost = m.emissiveIntensity > 0 ? 0.35 : 0;
      const r = Math.min(255, Math.round((Math.sqrt(m.color[0]) + boost) * 230));
      const g = Math.min(255, Math.round((Math.sqrt(m.color[1]) + boost) * 230));
      const b = Math.min(255, Math.round((Math.sqrt(m.color[2]) + boost) * 230));
      ctx.beginPath();
      ctx.arc(sx, sy, rad, 0, Math.PI * 2);
      ctx.fillStyle = \`rgb(\${r},\${g},\${b})\`;
      ctx.fill();
    }
  };

  const boot = async () => {
    await import("./game.js?t=" + Date.now());
    const host = globalThis.__threert;
    if (!host) throw new Error("game.js did not install __threert");
    host.setup("web", 1);
    canvas.addEventListener("click", (ev) => {
      const rect = canvas.getBoundingClientRect();
      const u = (ev.clientX - rect.left) / Math.max(1, rect.width);
      const v = (ev.clientY - rect.top) / Math.max(1, rect.height);
      host.event("click", JSON.stringify({ target: "orb", u, v }), Date.now());
    });
    window.addEventListener("keydown", (ev) => {
      const desc = JSON.parse(host.describe());
      const key = ev.key.length === 1 ? ev.key.toUpperCase() : ev.key;
      const handler = desc.keys?.[key];
      if (handler) host.event(handler, "{}", Date.now());
    });
    let last = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      try { host.frame(dt, Date.now()); } catch (e) { console.error(e); }
      drawFrame();
      if (hudEl) {
        try { hudEl.textContent = "State: " + JSON.stringify(JSON.parse(host.state()).state); } catch {}
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  boot().catch((e) => {
    if (errEl) { errEl.hidden = false; errEl.textContent = String(e?.stack || e); }
    console.error(e);
  });

  if (${options.liveReload ? "true" : "false"} && typeof EventSource !== "undefined") {
    const es = new EventSource("/__threert/events");
    es.addEventListener("reload", () => location.reload());
    es.addEventListener("build_error", (ev) => {
      if (errEl) { errEl.hidden = false; errEl.textContent = JSON.parse(ev.data).error; }
    });
  }
})();
`;
}

export function buildWebPreviewHtml(title: string, id: string): string {
  const safeTitle = title.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} — ThreeRT</title>
<style>
  html, body { margin: 0; height: 100%; background: #0b0d12; color: #e8e6e1; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; }
  #view { display: block; width: 100%; height: 100%; cursor: pointer; }
  .bar { position: fixed; top: 12px; left: 14px; right: 14px; display: flex; justify-content: space-between; align-items: center; pointer-events: none; gap: 12px; }
  .pill { pointer-events: auto; background: rgba(18, 20, 26, 0.82); border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 6px 11px; backdrop-filter: blur(10px); }
  .pill a { color: #ffb454; text-decoration: none; }
  #hud { position: fixed; bottom: 12px; left: 14px; background: rgba(18, 20, 26, 0.78); border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; padding: 5px 10px; }
  #error { position: fixed; inset: 56px 14px auto 14px; background: rgba(110, 18, 24, 0.94); border: 1px solid #ff6b6b; border-radius: 10px; padding: 12px 14px; white-space: pre-wrap; z-index: 10; }
</style>
</head>
<body>
<canvas id="view"></canvas>
<div class="bar">
  <div class="pill"><b id="status">${safeTitle}</b></div>
  <div class="pill">Open traced: <a id="nativeLink" href="threert://127.0.0.1:8790">${id}</a></div>
</div>
<div id="hud">Loading…</div>
<pre id="error" hidden></pre>
<script>
  const link = document.getElementById("nativeLink");
  if (link && location.host) {
    const scheme = location.protocol === "https:" ? "threerts://" : "threert://";
    link.href = scheme + location.host + location.pathname.replace(/index\\.html$/, "");
    link.textContent = link.href;
  }
</script>
<script type="module" src="./web.js"></script>
</body>
</html>
`;
}

/**
 * Implements `threert pack [entry]` (`site/docs/index.html` §05 & `site/README.md` §190): writes a complete `threert/1`
 * static package directory (`threert.json`, `game.js`, `game.mjs`, `index.html`, `web.js`, `presets/`, `assets/`).
 */
export async function packGame(target?: string, options: PackOptions = {}): Promise<PackedGame> {
  const sdkRoot = resolve(options.sdkRoot ?? REPO_ROOT);
  const { entry, projectDir, config } = discoverEntry(target, options.cwd);
  const checked = await checkGame(entry, { cwd: options.cwd, sdkRoot, typecheck: false });
  const bundled = await bundleEntryCode(entry, sdkRoot);
  const moduleCode = await bundleModuleCode(entry, sdkRoot);

  const outDir = resolve(options.cwd ?? projectDir, options.outDir ?? join(projectDir, "dist"));
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const id = slugifyId(options.id ?? config.id ?? basename(entry));
  const name = options.name ?? config.name ?? checked.settings?.name ?? id;
  const version = options.version ?? config.version ?? "0.1.0";

  // Copy presets/*.json so standalone native & web clients have deterministic render presets alongside the bundle.
  const presetsSrc = join(sdkRoot, "presets");
  if (existsSync(presetsSrc)) {
    mkdirSync(join(outDir, "presets"), { recursive: true });
    for (const f of readdirSync(presetsSrc)) {
      if (f.endsWith(".json")) cpSync(join(presetsSrc, f), join(outDir, "presets", f));
    }
  }

  // Copy project assets directory and any relative referenced assets that exist in projectDir or sdkRoot.
  const assetsMap = new Map<string, PackageAssetEntry>();
  const projectAssetsDir = join(projectDir, config.assetsDir ?? "assets");
  if (existsSync(projectAssetsDir)) {
    cpSync(projectAssetsDir, join(outDir, "assets"), { recursive: true });
    for (const a of collectAssets(join(outDir, "assets"), "assets")) {
      assetsMap.set(a.path, a);
    }
  }

  for (const ref of checked.assetsRead) {
    const clean = ref.replace(/^\/+/, "");
    if (clean.includes("..") || assetsMap.has(clean)) continue;
    const srcCandidate = [join(projectDir, clean), join(sdkRoot, clean)].find((p) => existsSync(p));
    if (srcCandidate) {
      const dst = join(outDir, clean);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(srcCandidate, dst);
      const bytes = readFileSync(dst);
      assetsMap.set(clean, { path: clean, size: bytes.length, sha256: sha256Hex(bytes) });
    }
  }

  const assets = [...assetsMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const manifest: ThreeRTPackageManifest = {
    format: "threert/1",
    id,
    name,
    version,
    hash: bundled.hash,
    entry: "game.js",
    module: "game.mjs",
    web: "index.html",
    minClient: config.minClient ?? CLIENT_VERSION,
    assets,
  };

  writeFileSync(join(outDir, "game.js"), bundled.code);
  writeFileSync(join(outDir, "game.mjs"), moduleCode);
  writeFileSync(join(outDir, "web.js"), buildWebPreviewJs({ liveReload: options.liveReload ?? false }));
  writeFileSync(join(outDir, "index.html"), buildWebPreviewHtml(name, id));
  writeFileSync(join(outDir, "threert.json"), JSON.stringify(manifest, null, 2) + "\n");

  return {
    outDir,
    manifest,
    files: ["threert.json", "game.js", "game.mjs", "web.js", "index.html", ...assets.map((a) => a.path)],
  };
}
