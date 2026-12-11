/**
 * Apple clients & threert/1 showcase packaging orchestrator.
 *
 * Usage:
 *   node tools/package-apple.ts --dry-run [--out out/apple-packages]
 *   node tools/package-apple.ts [--macos] [--ios] [--test] [--device] [--out out/apple-packages]
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkGame, packGame, REPO_ROOT, sha256Hex, type ThreeRTPackageManifest } from "../clients/cli/src/index.ts";
import { installAssets } from "../showcase/assets.ts";

export interface PackageAppleOptions {
  dryRun?: boolean;
  macos?: boolean;
  ios?: boolean;
  test?: boolean;
  device?: boolean;
  outDir?: string;
}

export interface ShowcasePackResult {
  id: string;
  outDir: string;
  manifest: ThreeRTPackageManifest;
  gameBytes: number;
}

const HELP = `Usage: node tools/package-apple.ts [options]

Options:
  --dry-run       Pack and verify all showcase/cases.json + hello as threert/1 packages, and verify Apple project files
  --macos         Build ThreeRT.app via clients/macos/build.sh and package ThreeRT-macOS.dmg
  --ios           Build ThreeRT-iOS.app via clients/ios/build.sh and stage simulator/device .app
  --test          Pass --test to macOS / iOS build scripts
  --device        Pass --device to clients/ios/build.sh (iphoneos build)
  --out <dir>     Output root directory (default: out/apple-packages)
  -h, --help      Show this help message
`;

function verifyPackedManifest(pkgDir: string): ThreeRTPackageManifest {
  const manifestPath = join(pkgDir, "threert.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing threert.json in ${pkgDir}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ThreeRTPackageManifest;
  if (manifest.format !== "threert/1") {
    throw new Error(`Unexpected manifest format "${manifest.format}" in ${manifestPath}`);
  }
  for (const rel of [manifest.entry, manifest.module, manifest.web, "web.js"].filter((x): x is string => Boolean(x))) {
    const full = join(pkgDir, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing packaged file ${rel} in ${pkgDir}`);
    }
  }
  const actualHash = sha256Hex(readFileSync(join(pkgDir, manifest.entry)));
  if (actualHash !== manifest.hash) {
    throw new Error(`Hash mismatch for ${manifest.entry} in ${pkgDir}: expected ${manifest.hash}, got ${actualHash}`);
  }
  for (const asset of manifest.assets) {
    const assetPath = join(pkgDir, asset.path);
    if (!existsSync(assetPath)) {
      throw new Error(`Missing packaged asset ${asset.path} in ${pkgDir}`);
    }
    const bytes = readFileSync(assetPath);
    if (bytes.length !== asset.size) {
      throw new Error(`Asset size mismatch for ${asset.path}: expected ${asset.size}, got ${bytes.length}`);
    }
    const assetHash = sha256Hex(bytes);
    if (assetHash !== asset.sha256) {
      throw new Error(`Asset sha256 mismatch for ${asset.path}: expected ${asset.sha256}, got ${assetHash}`);
    }
  }
  return manifest;
}

export async function packAllShowcases(outRoot: string): Promise<ShowcasePackResult[]> {
  installAssets();

  const casesPath = join(REPO_ROOT, "showcase/cases.json");
  const caseIds = JSON.parse(readFileSync(casesPath, "utf8")) as string[];
  const allIds = [...new Set([...caseIds, "hello"])];
  const results: ShowcasePackResult[] = [];

  for (const id of allIds) {
    const entry = join(REPO_ROOT, "showcase", id, `${id}.game.ts`);
    if (!existsSync(entry)) {
      throw new Error(`Missing showcase entry: ${entry}`);
    }
    const checkReport = await checkGame(entry, { sdkRoot: REPO_ROOT, typecheck: false });
    if (checkReport.framesRun !== 3) {
      throw new Error(`Showcase ${id} ran ${checkReport.framesRun} frames instead of 3`);
    }
    const pkgOut = join(outRoot, "showcase", id);
    const packed = await packGame(entry, {
      cwd: join(REPO_ROOT, "showcase", id),
      outDir: pkgOut,
      sdkRoot: REPO_ROOT,
      id,
    });
    const verified = verifyPackedManifest(pkgOut);
    results.push({
      id,
      outDir: pkgOut,
      manifest: verified,
      gameBytes: statSync(join(pkgOut, verified.entry)).size,
    });
  }
  return results;
}

function verifyAppleProjectScaffold(): void {
  const requiredFiles = [
    "clients/ffi/Cargo.toml",
    "clients/ffi/include/threert_client.h",
    "clients/ffi/include/module.modulemap",
    "clients/macos/project.yml",
    "clients/macos/build.sh",
    "clients/ios/project.yml",
    "clients/ios/build.sh",
  ];
  for (const rel of requiredFiles) {
    const full = join(REPO_ROOT, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required Apple client file: ${rel}`);
    }
  }
}

function buildMacosArtifact(outRoot: string, runTests: boolean): void {
  const script = join(REPO_ROOT, "clients/macos/build.sh");
  const args = ["--build-ffi"];
  if (runTests) args.push("--test");
  execFileSync(script, args, { cwd: REPO_ROOT, stdio: "inherit" });

  const builtApp = join(REPO_ROOT, "clients/macos/.build/Build/Products/Release/ThreeRT.app");
  if (!existsSync(join(builtApp, "Contents/MacOS/ThreeRT"))) {
    throw new Error(`Missing built ThreeRT.app binary at ${builtApp}`);
  }
  const distDir = join(outRoot, "dist/macos");
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  const stagedApp = join(distDir, "ThreeRT.app");
  cpSync(builtApp, stagedApp, { recursive: true });

  const dmgPath = join(outRoot, "dist/ThreeRT-macOS.dmg");
  rmSync(dmgPath, { force: true });
  execFileSync("hdiutil", ["create", "-volname", "ThreeRT", "-srcfolder", stagedApp, "-ov", "-format", "UDZO", dmgPath], {
    stdio: "inherit",
  });
  console.log(`✓ packaged macOS DMG -> ${dmgPath}`);
}

function buildIosArtifact(outRoot: string, runTests: boolean, device: boolean): void {
  const script = join(REPO_ROOT, "clients/ios/build.sh");
  const args = ["--build-ffi"];
  if (device) args.push("--device");
  if (runTests && !device) args.push("--test");
  execFileSync(script, args, { cwd: REPO_ROOT, stdio: "inherit" });

  const productDir = device ? "Release-iphoneos" : "Release-iphonesimulator";
  const builtApp = join(REPO_ROOT, `clients/ios/.build/Build/Products/${productDir}/ThreeRT-iOS.app`);
  if (!existsSync(join(builtApp, "ThreeRT-iOS"))) {
    throw new Error(`Missing built ThreeRT-iOS.app binary at ${builtApp}`);
  }
  const distDir = join(outRoot, "dist/ios", productDir);
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  cpSync(builtApp, join(distDir, "ThreeRT-iOS.app"), { recursive: true });
  console.log(`✓ staged iOS app (${productDir}) -> ${join(distDir, "ThreeRT-iOS.app")}`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(HELP.trim());
    return;
  }
  const outFlagIdx = argv.indexOf("--out");
  const outRoot = resolve(REPO_ROOT, outFlagIdx >= 0 && argv[outFlagIdx + 1] ? argv[outFlagIdx + 1] : "out/apple-packages");
  const dryRun = argv.includes("--dry-run");
  const wantMacos = argv.includes("--macos");
  const wantIos = argv.includes("--ios");
  const runTests = argv.includes("--test");
  const device = argv.includes("--device");

  verifyAppleProjectScaffold();
  const showcases = await packAllShowcases(outRoot);
  for (const s of showcases) {
    console.log(
      `✓ ${s.id.padEnd(14)} ${s.manifest.format} · hash ${s.manifest.hash.slice(0, 8)} · ${(s.gameBytes / 1024).toFixed(1)} KiB · ${s.manifest.assets.length} asset(s)`,
    );
  }

  if (dryRun) {
    console.log(`✓ dry-run verified ${showcases.length} showcase packages + Apple scaffold in ${outRoot}`);
    return;
  }

  if (wantMacos || (!wantMacos && !wantIos)) {
    buildMacosArtifact(outRoot, runTests);
  }
  if (wantIos || (!wantMacos && !wantIos)) {
    buildIosArtifact(outRoot, runTests, device);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`package-apple: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
