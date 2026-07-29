// Bundles the two self-contained ESM entrypoints (runner/scripts/build.mjs pattern):
//   dist/switchboard.mjs  — the CLI bin
//   dist/hook.mjs         — the hook bundle `switchboard init` copies into repos
// Only node builtins are used, so nothing is external.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const entries = [
  { entry: "index.ts", out: "switchboard.mjs" },
  { entry: "hookmain.ts", out: "hook.mjs" },
];

for (const { entry, out } of entries) {
  const outfile = path.join(root, "dist", out);
  const result = await build({
    entryPoints: [path.join(root, "src", entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    write: false,
  });

  // Compose the final file by hand: strip any surviving shebang, then prepend
  // the node shebang plus a createRequire shim (ESM output has no `require`
  // for any CJS-interop helpers esbuild emits).
  const bundled = result.outputFiles[0].text.replace(/^#![^\n]*\n/, "");
  const header = [
    "#!/usr/bin/env node",
    'import { createRequire } from "node:module";',
    "const require = createRequire(import.meta.url);",
    "",
  ].join("\n");

  mkdirSync(path.dirname(outfile), { recursive: true });
  writeFileSync(outfile, header + bundled);
  // npm only preserves the executable bit if it is set in the packed tarball
  chmodSync(outfile, 0o755);
  console.log(`built ${path.relative(process.cwd(), outfile)}`);
}
