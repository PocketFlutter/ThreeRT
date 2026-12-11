import { encodePNG } from "@threert/scene";
import type { LiveVmSession } from "./check.ts";

/** Synthesizes a deterministic RGBA PNG frame preview from an active headless VM session (`threert shot`). */
export function renderSessionSnapshotPng(session: LiveVmSession, width = 320, height = 180): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(1, height - 1);
    const rBg = Math.round(24 * (1 - t) + 11 * t);
    const gBg = Math.round(32 * (1 - t) + 14 * t);
    const bBg = Math.round(48 * (1 - t) + 20 * t);
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = rBg;
      rgba[idx + 1] = gBg;
      rgba[idx + 2] = bBg;
      rgba[idx + 3] = 255;
    }
  }

  let camPos: [number, number, number] = [0, 1.5, 4.2];
  let fov = 40;
  for (const [id, o] of session.objectsById) {
    if (o.kind === "camera") {
      const trs = session.transformsById.get(id);
      if (trs) camPos = [trs[0], trs[1], trs[2]];
      fov = o.camera.fov;
      break;
    }
  }
  const focal = 1 / Math.tan((fov * Math.PI) / 360);

  for (const [id, o] of session.objectsById) {
    if (o.kind !== "mesh") continue;
    const trs = session.transformsById.get(id) ?? [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    const dz = camPos[2] - trs[2];
    if (dz <= 0.05) continue;
    const mat = session.materialsById.get(o.material);
    const col = mat?.color ?? [0.8, 0.8, 0.8];
    const glow = (mat?.emissiveIntensity ?? 0) > 0 ? 0.3 : 0;
    const cr = Math.min(255, Math.round((Math.sqrt(Math.max(0, col[0])) + glow) * 230));
    const cg = Math.min(255, Math.round((Math.sqrt(Math.max(0, col[1])) + glow) * 230));
    const cb = Math.min(255, Math.round((Math.sqrt(Math.max(0, col[2])) + glow) * 230));

    const sx = Math.round(width * 0.5 + ((trs[0] - camPos[0]) / dz) * focal * (height * 0.5));
    const sy = Math.round(height * 0.5 - ((trs[1] - camPos[1]) / dz) * focal * (height * 0.5));
    const rad = Math.max(
      4,
      Math.min(Math.floor(height * 0.45), Math.round(((Math.max(trs[7], trs[8], trs[9]) * 0.5) / dz) * focal * (height * 0.5))),
    );
    const r2 = rad * rad;
    for (let py = Math.max(0, sy - rad); py <= Math.min(height - 1, sy + rad); py++) {
      for (let px = Math.max(0, sx - rad); px <= Math.min(width - 1, sx + rad); px++) {
        const dx = px - sx;
        const dy = py - sy;
        if (dx * dx + dy * dy <= r2) {
          const idx = (py * width + px) * 4;
          rgba[idx] = cr;
          rgba[idx + 1] = cg;
          rgba[idx + 2] = cb;
          rgba[idx + 3] = 255;
        }
      }
    }
  }
  return encodePNG(width, height, rgba);
}
