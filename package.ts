import { build } from "esbuild";
import { rmSync } from "node:fs";

(async () => {
  const zipName = process.env.ZIP_NAME || "authoriser";

  // An earlier build may have left a CommonJS handler.js in the folder, or in the zip that `zip -r` would add to.
  // Lambda could load it instead of handler.mjs
  for (const staleOutput of [`${zipName}/handler.js`, `${zipName}/handler.js.map`, `${zipName}.zip`]) {
    rmSync(staleOutput, { force: true });
  }

  await build({
    entryPoints: ["src/handler.ts"],
    outfile: `${zipName}/handler.mjs`,
    bundle: true,
    minify: true,
    sourcemap: process.argv.includes("--source-map"),
    logLevel: "info",
    platform: "node",
    target: "node24",
    // The handler waits for the signing keys with a top-level await, which needs an ES module
    format: "esm",
    // jsonwebtoken is CommonJS, and calls require() for Node's own modules
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  });
})();
