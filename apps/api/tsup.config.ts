import { defineConfig } from "tsup";

// Bundle workspace packages (@pcs/*) into the output; keep npm dependencies external.
// The seed CLI is built to dist/seed/cli.js, the same depth as src/seed/cli.ts, so the
// migrations path in db/migrate.ts (../../migrations) still resolves. No code splitting, so
// that code is never moved into a shared chunk at a different depth.
export default defineConfig({
  entry: { index: "src/index.ts", "seed/cli": "src/seed/cli.ts" },
  format: ["esm"],
  target: "node22",
  clean: true,
  splitting: false,
  noExternal: [/^@pcs\//],
});
