// Ensures @psc/shared and @psc/core are resolvable inside node_modules even on locked-down Windows hosts
// where npm cannot create workspace symlinks/junctions (EPERM).
// Emits package-local ESM JavaScript (.js) + real TypeScript declarations (.d.ts) under node_modules/@psc/<pkg>/dist/
// so Node 26+ and tsc can import both root ("@psc/core") and subpaths ("@psc/core/drivers/cli") without symlinks,
// without TS stripping in node_modules, and without out-of-package export targets.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const force = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes("--force");
const targets = [
  { name: "@psc/shared", dir: "packages/shared" },
  { name: "@psc/core", dir: "packages/core" },
];

function collectTsFiles(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectTsFiles(p));
    else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(p);
  }
  return out.sort();
}

function sourceStamp(files) {
  const h = createHash("sha256");
  h.update("emit-strict-v2\n");
  for (const f of files) {
    const st = statSync(f);
    h.update(`${f}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
  }
  return h.digest("hex");
}

function rewriteRelativeTsSpecifiers(code) {
  return code
    .replace(/(from\s+["'])(\.\.?\/[^"']+?)\.ts(["'])/g, "$1$2.js$3")
    .replace(/(import\s*\(\s*["'])(\.\.?\/[^"']+?)\.ts(["']\s*\))/g, "$1$2.js$3")
    .replace(/(import\s+["'])(\.\.?\/[^"']+?)\.ts(["'])/g, "$1$2.js$3");
}

async function loadTypeScript() {
  const tsPath = join(root, "node_modules", "typescript", "lib", "typescript.js");
  if (!existsSync(tsPath)) return null;
  const mod = await import(pathToFileURL(tsPath).href);
  return mod.default ?? mod;
}

let ts;

for (const t of targets) {
  const dst = join(root, "node_modules", ...t.name.split("/"));
  try {
    if (existsSync(dst)) {
      const st = lstatSync(dst);
      if (st.isSymbolicLink()) {
        if (!force) continue;
        // CRITICAL: unlink symlink/junction BEFORE writing so we never mutate packages/<pkg>/package.json!
        unlinkSync(dst);
      }
    }
  } catch { /* proceed to materialize */ }

  const srcDir = join(root, t.dir, "src");
  if (!existsSync(srcDir)) continue;
  const files = collectTsFiles(srcDir);
  const stamp = sourceStamp(files);
  const stampFile = join(dst, ".psc-stamp");
  if (!force && existsSync(stampFile) && existsSync(join(dst, "dist", "index.js")) && existsSync(join(dst, "dist", "index.d.ts"))) {
    try {
      if (readFileSync(stampFile, "utf8").trim() === stamp) continue;
    } catch { /* rebuild */ }
  }

  ts ??= await loadTypeScript();
  if (!ts) {
    console.error(`[ensure-workspaces] typescript not installed yet under ${root}/node_modules/typescript; skipping ${t.name}`);
    continue;
  }

  const distDir = join(dst, "dist");
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  // Emit real .js + .d.ts files locally inside node_modules/@psc/<pkg>/dist using TypeScript's compiler API.
  const opts = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    declaration: true,
    emitDeclarationOnly: false,
    allowImportingTsExtensions: true,
    rewriteRelativeImportExtensions: true,
    rootDir: srcDir,
    outDir: distDir,
    skipLibCheck: true,
    strict: true,
    noUncheckedIndexedAccess: true,
    esModuleInterop: true,
    noEmitOnError: false,
  };
  const prog = ts.createProgram(files, opts);
  prog.emit(undefined, (fileName, text) => {
    mkdirSync(dirname(fileName), { recursive: true });
    writeFileSync(fileName, fileName.endsWith(".js") || fileName.endsWith(".d.ts") ? rewriteRelativeTsSpecifiers(text) : text);
  });

  // Fallback check: ensure every .js exists even if a file had type-only constructs
  for (const f of files) {
    const rel = relative(srcDir, f).replace(/\\/g, "/").replace(/\.ts$/, ".js");
    const outJs = join(distDir, rel);
    if (!existsSync(outJs)) {
      mkdirSync(dirname(outJs), { recursive: true });
      const emitted = ts.transpileModule(readFileSync(f, "utf8"), {
        fileName: f,
        compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
      });
      writeFileSync(outJs, rewriteRelativeTsSpecifiers(emitted.outputText));
    }
  }

  writeFileSync(join(dst, "package.json"), JSON.stringify({
    name: t.name,
    private: true,
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./*": { types: "./dist/*.d.ts", default: "./dist/*.js" },
      "./*.js": { types: "./dist/*.d.ts", default: "./dist/*.js" },
    },
  }, null, 2) + "\n");
  writeFileSync(stampFile, `${stamp}\n`);
}
