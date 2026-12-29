import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

// Plain Vite SPA. Builds to `dist/`. Deploys to Vercel with Framework Preset = Vite.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  server: {
    host: "::",
    port: 8080,
    strictPort: false,
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    // Keep the data router cacheable across changes to the app entry.
    rollupOptions: {
      output: { manualChunks: { router: ["react-router-dom"] } },
    },
  },
});
