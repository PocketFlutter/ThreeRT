import { writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { checkGame, createHeadlessSession, formatCheckReport } from "./check.ts";
import { createProject } from "./create.ts";
import { evaluateGameQuery, queryDevSession, startDevServer, type GameSessionQuery } from "./dev.ts";
import { CLIENT_VERSION } from "./manifest.ts";
import { packGame } from "./pack.ts";

const HELP = `threert ${CLIENT_VERSION} — ThreeRT developer CLI

Usage:
  threert create <dir> [--force]              Create a new ThreeRT game project from template
  threert dev [entry] [--port 8790]           Start live-reload dev server + QR code + browser preview
  threert check [entry] [--json]              Bundle, typecheck, and run setup() + 3 frames headlessly
  threert pack [entry] [-o dist]              Build a static threert/1 package for any web host
  threert state [entry] [--port 8790]         Read committed game state
  threert event <name> [json] [--entry file]  Dispatch a game handler event
  threert click [u] [v] [--target id]         Dispatch a game pointer interaction
  threert key <KEY> [--entry file]            Send a mapped game input symbol
  threert shot [out.png] [--entry file]       Render a preview PNG frame
`;

function optValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function runOrFallbackSession(port: number, entryArg: string | undefined, query: GameSessionQuery) {
  const active = await queryDevSession(port, query);
  if (active.ok) return active;
  const session = await createHeadlessSession(entryArg, { typecheck: false });
  return evaluateGameQuery(session, query);
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(HELP.trim());
    return;
  }
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    console.log(CLIENT_VERSION);
    return;
  }

  const rest = argv.slice(1);
  const positional = rest.filter((a, i) => !a.startsWith("-") && !["-o", "--out", "--port", "--target", "--entry"].includes(rest[i - 1] ?? ""));
  const port = Number(optValue(rest, "--port") ?? process.env.PORT ?? 8790);
  const entryOpt = optValue(rest, "--entry");

  switch (cmd) {
    case "create": {
      const dir = positional[0];
      if (!dir) throw new Error("usage: threert create <dir> [--force]");
      const created = createProject(dir, { force: rest.includes("--force") });
      console.log(`✓ created ${created.id} in ${created.dir}`);
      console.log(`  cd ${basename(created.dir)} && threert dev`);
      return;
    }

    case "check": {
      const report = await checkGame(positional[0], { typecheck: !rest.includes("--no-typecheck") });
      if (rest.includes("--json")) {
        const { bundleCode: _code, ...summary } = report;
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(formatCheckReport(report));
      }
      if (report.assetsMissing.length > 0 && rest.includes("--strict-assets")) {
        process.exitCode = 1;
      }
      return;
    }

    case "pack": {
      const outDir = optValue(rest, "-o") ?? optValue(rest, "--out");
      const packed = await packGame(positional[0], { outDir });
      console.log(`✓ packed ${packed.manifest.id}@${packed.manifest.version} -> ${packed.outDir}`);
      console.log(`  manifest  threert.json (${packed.manifest.format} · hash ${packed.manifest.hash.slice(0, 8)} · ${packed.manifest.assets.length} assets)`);
      return;
    }

    case "dev": {
      const srv = await startDevServer(positional[0], {
        port,
        onBuild(info) {
          if (info.ok) {
            console.log(`✓ built ${(info.hash ?? "").slice(0, 8)} · ${((info.bytes ?? 0) / 1024).toFixed(0)} KiB · ${info.ms.toFixed(0)} ms`);
          } else {
            console.error(`✗ build error (${info.ms.toFixed(0)} ms): ${info.error}`);
          }
        },
        onClientLog(entry) {
          console.log(`  [client:${entry.level}] ${entry.text}`);
        },
      });
      const m = srv.manifest();
      console.log(`\n  ThreeRT dev server · ${m.id}`);
      console.log(`  Local   ${srv.localUrl}`);
      console.log(`  iPhone  ${srv.nativeUrl} (scan with the ThreeRT app)`);
      console.log(`  Web     ${srv.webUrl} (three.js, any browser)\n`);
      if (!rest.includes("--no-qr")) {
        console.log(srv.qrAscii + "\n");
      }
      console.log(`  editing ${m.id} — every save rebuilds and reloads every client`);

      const shutdown = async () => {
        await srv.close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      return;
    }

    case "state": {
      const r = await runOrFallbackSession(port, entryOpt ?? positional[0], { kind: "readState" });
      if (!r.ok) throw new Error(r.error ?? "state command failed");
      console.log(JSON.stringify({ seq: r.seq, state: r.state }, null, 2));
      return;
    }

    case "event": {
      const type = positional[0];
      if (!type) throw new Error("usage: threert event <name> [jsonPayload]");
      const payload = positional[1] ? (JSON.parse(positional[1]) as unknown) : {};
      const r = await runOrFallbackSession(port, entryOpt, { kind: "dispatchEvent", type, payload });
      if (!r.ok) throw new Error(r.error ?? "event command failed");
      console.log(JSON.stringify({ seq: r.seq, state: r.state, log: r.log }, null, 2));
      return;
    }

    case "click": {
      const u = positional[0] !== undefined ? Number(positional[0]) : 0.5;
      const v = positional[1] !== undefined ? Number(positional[1]) : 0.5;
      const target = optValue(rest, "--target");
      const r = await runOrFallbackSession(port, entryOpt, { kind: "scenePick", u, v, ...(target ? { target } : {}) });
      if (!r.ok) throw new Error(r.error ?? "click command failed");
      console.log(JSON.stringify({ seq: r.seq, state: r.state, log: r.log }, null, 2));
      return;
    }

    case "key": {
      const symbol = positional[0];
      if (!symbol) throw new Error("usage: threert key <KEY>");
      const r = await runOrFallbackSession(port, entryOpt, { kind: "sceneInput", symbol });
      if (!r.ok) throw new Error(r.error ?? "key command failed");
      console.log(JSON.stringify({ seq: r.seq, state: r.state, log: r.log }, null, 2));
      return;
    }

    case "shot": {
      const outPath = resolve(positional[0] ?? "shot.png");
      const r = await runOrFallbackSession(port, entryOpt, { kind: "renderPreview", outPath });
      if (!r.ok || !r.image) throw new Error(r.error ?? "shot command failed");
      writeFileSync(outPath, r.image);
      console.log(`✓ shot ${outPath} (${r.width}x${r.height} · ${(r.image.byteLength / 1024).toFixed(1)} KiB)`);
      return;
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run "threert --help" for usage.`);
  }
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`threert: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
