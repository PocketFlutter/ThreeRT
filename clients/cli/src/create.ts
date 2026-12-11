import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { REPO_ROOT, slugifyId } from "./manifest.ts";

export interface CreateProjectOptions {
  name?: string;
  sdkRoot?: string;
  force?: boolean;
}

export interface CreatedProject {
  dir: string;
  id: string;
  files: string[];
}

/**
 * Implements `threert create <dir>` (`site/docs/index.html` §04): scaffolds an interactive ThreeRT game project with
 * `game.ts`, `threert.config.json`, `package.json`, `tsconfig.json` mapped to the ThreeRT SDK, `AGENTS.md`, and `CLAUDE.md`.
 */
export function createProject(targetDir: string, options: CreateProjectOptions = {}): CreatedProject {
  const dir = resolve(targetDir);
  const sdkRoot = resolve(options.sdkRoot ?? REPO_ROOT);
  if (existsSync(dir) && !options.force) {
    const existing = readdirSync(dir).filter((f) => !f.startsWith("."));
    if (existing.length > 0) {
      throw new Error(`Directory "${dir}" is not empty (pass --force to overwrite template files)`);
    }
  }
  mkdirSync(join(dir, "assets"), { recursive: true });

  const rawName = options.name ?? basename(dir);
  const id = slugifyId(rawName);
  const relPath = (sub: string) => {
    const rel = relative(dir, join(sdkRoot, sub)).replace(/\\/g, "/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  };

  const pkgJson = {
    name: id,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "threert dev",
      check: "threert check",
      pack: "threert pack",
    },
  };

  const threertConfig = {
    id,
    name: rawName,
    version: "0.1.0",
    entry: "game.ts",
    assetsDir: "assets",
    minClient: "0.1.0",
  };

  const tsconfig = {
    compilerOptions: {
      target: "es2023",
      module: "esnext",
      moduleResolution: "bundler",
      lib: ["es2023"],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
      isolatedModules: true,
      paths: {
        "@threert/scene": [relPath("packages/scene/src/index.ts")],
        "@threert/gameplay": [relPath("packages/gameplay/src/index.ts")],
        "@threert/voxel": [relPath("packages/voxel/src/index.ts")],
        "@threert/three": [relPath("packages/three/src/index.ts")],
      },
    },
    include: ["game.ts", "src/**/*.ts"],
  };

  const gameTs = `import {
  BoxGeometry,
  Color,
  DirectionalLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SkyAtmosphere,
  SphereGeometry,
} from "@threert/scene";
import { defineGame, hud } from "@threert/gameplay";

export default defineGame<{ lit: boolean; clicks: number }>({
  state: { lit: true, clicks: 0 },

  setup() {
    const scene = new Scene();
    const sun = new DirectionalLight(0xffffff, 80_000).setSunAngles(34, 40);
    sun.id = "sun";
    scene.add(sun);
    scene.environment = new SkyAtmosphere({ sun });

    const floor = new Mesh(
      new BoxGeometry(8, 0.2, 8),
      new MeshStandardMaterial({ color: 0x6f747d, roughness: 0.55 }),
    );
    floor.id = "floor";
    floor.position.y = -0.1;
    scene.add(floor);

    const orb = new Mesh(
      new SphereGeometry(0.55, 48, 24),
      new MeshStandardMaterial({
        color: new Color().setRGB(1.0, 0.76, 0.33),
        metalness: 0.25,
        roughness: 0.2,
        emissive: new Color().setRGB(1.0, 0.58, 0.18),
        emissiveIntensity: 1800,
      }),
    );
    orb.id = "orb";
    orb.position.y = 0.55;
    scene.add(orb);

    const camera = new PerspectiveCamera(40, 16 / 9, 0.05, 200);
    camera.position.set(0, 1.6, 4.4);
    camera.lookAt(0, 0.55, 0);
    scene.add(camera);

    return {
      scene,
      camera,
      options: { name: ${JSON.stringify(id)}, preset: "preview" as const, width: 1280, height: 720 },
    };
  },

  handlers: {
    click(tx) {
      tx.state.lit = !tx.state.lit;
      tx.state.clicks += 1;
    },
    toggle(tx) {
      tx.state.lit = !tx.state.lit;
    },
  },
  keys: { L: "toggle" },

  frame(f) {
    const orb = f.object("orb") as Mesh;
    orb.material.emissiveIntensity = f.state.lit ? 1800 : 0;
    orb.position.y = 0.55 + 0.08 * Math.sin(f.time * 2.2);
    hud.set({
      items: [
        {
          type: "text",
          anchor: "top-left",
          text: \`\${f.state.lit ? "Lit" : "Dim"} · clicks: \${f.state.clicks} (click or press L)\`,
        },
      ],
    });
  },
});
`;

  const agentGuide = `# ThreeRT Agent Workflow (${rawName})

This directory is a ThreeRT game project (\`format: "threert/1"\`).

## Core Commands
- \`threert check\` — Typechecks, bundles \`game.ts\`, and executes \`setup()\` + 3 frames headlessly (objects, lights, handlers, keys, assets).
- \`threert dev\` — Starts the live-reload dev server (\`http://127.0.0.1:8790\` and \`threert://<lan-ip>:8790\`) with QR code and browser preview.
- \`threert state\` / \`threert event <name> [json]\` / \`threert click <u> <v>\` / \`threert key <K>\` / \`threert shot [out.png]\` — Drives and inspects the running dev session from the terminal.
- \`threert pack\` — Emits a static \`dist/\` package (\`threert.json\`, \`game.js\`, \`game.mjs\`, \`index.html\`, \`web.js\`, \`assets/\`) for any web host.

## Architecture Rules
1. \`setup()\` builds the \`Scene\` and \`PerspectiveCamera\` using physical units (directional lights in lux, point/spot in candela, area/emissive in nits).
2. \`handlers\` mutate \`tx.state\` transactionally (use \`tx.decide(cond, reason)\` to guard preconditions).
3. \`frame(f)\` derives scene transforms, materials, and \`hud.set(...)\` deterministically from \`f.state\` and \`f.time\`.
`;

  const filesToWrite: [string, string][] = [
    ["package.json", JSON.stringify(pkgJson, null, 2) + "\n"],
    ["threert.config.json", JSON.stringify(threertConfig, null, 2) + "\n"],
    ["tsconfig.json", JSON.stringify(tsconfig, null, 2) + "\n"],
    ["game.ts", gameTs],
    ["AGENTS.md", agentGuide],
    ["CLAUDE.md", agentGuide],
  ];

  for (const [rel, content] of filesToWrite) {
    writeFileSync(join(dir, rel), content);
  }
  return { dir, id, files: filesToWrite.map(([rel]) => rel) };
}
