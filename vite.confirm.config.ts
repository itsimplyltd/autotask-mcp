import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Second single-file build, for the confirmation card (ui/confirm-card.html +
// ui/confirm-card.ts), written to ui/dist-confirm/confirm-card.html and
// embedded by scripts/embed-ui.mjs as src/generated/confirm-card-html.ts.
//
// A separate config rather than a second `input` in vite.config.ts:
// vite-plugin-singlefile inlines everything into one HTML file per build and
// cannot split two entries, and the host fetches exactly one HTML string per
// ui:// resource.
export default defineConfig({
  root: "ui",
  plugins: [viteSingleFile()],
  build: {
    outDir: "dist-confirm",
    emptyOutDir: true,
    target: "esnext",
    assetsInlineLimit: 100000000,
    rollupOptions: { input: "confirm-card.html" },
  },
});
