import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "es2022",
    // dist/ also holds index.bin and index.sharded.bin — the multi-hour
    // fingerprinting build's output, not build artifacts. Vite's default
    // emptyOutDir wipes the whole directory before every build, which would
    // silently destroy them. They're only ever recreated by
    // src/node/build-index.ts / write-index.ts, never by Vite.
    emptyOutDir: false,
  },
});
