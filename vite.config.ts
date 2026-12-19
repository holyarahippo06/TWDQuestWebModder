import { defineConfig } from "vite";

export default defineConfig({
  base: "./", // Works cleanly on GitHub Pages or any subpath
  build: {
    target: "es2022",
    outDir: "dist",
  },
});
