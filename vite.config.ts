import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { invitationPage, invitationPages, sitePage } from "./src/lib/public-pages";
import { headers, rewrites } from "./vercel.json";

const siteHeaders = Object.fromEntries(
  (headers.find((rule) => rule.source === "/(.*)")?.headers ?? []).map(({ key, value }) => [
    key,
    value,
  ]),
);

function pageHtml(html: string, page?: (typeof invitationPages)[number]) {
  const { title, description } = page ?? sitePage;
  const marker = "<!-- public-page -->";
  if (!html.includes(marker)) throw Error("Missing public page metadata slot");
  return html.replace(
    marker,
    [
      `<title>${title}</title>`,
      `<meta name="description" content="${description}" />`,
      `<meta property="og:title" content="${title}" />`,
      `<meta property="og:description" content="${description}" />`,
      ...(page ? ['<meta name="robots" content="noindex, nofollow" />'] : []),
    ].join("\n    "),
  );
}

// Derive all three documents from the same compiled SPA. Only static metadata
// differs, and the browser retains the incoming path for React Router.
function publicPages(): Plugin {
  return {
    name: "wedding-public-pages",
    enforce: "post",
    transformIndexHtml(html, ctx) {
      if (ctx.server)
        return pageHtml(html, invitationPage((ctx.originalUrl ?? ctx.path).split("?")[0]));
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string")
          throw Error("Missing app shell");
        for (const page of invitationPages)
          this.emitFile({
            type: "asset",
            fileName: page.file,
            source: pageHtml(index.source, page),
          });
        index.source = pageHtml(index.source);
      },
    },
    configurePreviewServer(server) {
      const rules = rewrites.map((rule) => ({
        path: new RegExp("^" + rule.source + "/?$"),
        destination: rule.destination,
      }));
      server.middlewares.use((req, _res, next) => {
        const pathname = req.url?.split("?")[0] ?? "";
        const match = rules.find((rule) => rule.path.test(pathname));
        if (match && invitationPages.some((page) => match.destination === "/" + page.file))
          req.url = match.destination;
        next();
      });
    },
  };
}

// Plain Vite SPA. Builds to `dist/`. Deploys to Vercel with Framework Preset = Vite.
export default defineConfig({
  plugins: [react(), tailwindcss(), publicPages()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  server: {
    headers: siteHeaders,
    host: "::",
    port: 8080,
    strictPort: false,
  },
  preview: { headers: siteHeaders },
  build: {
    outDir: "dist",
    sourcemap: false,
    // Keep the data router cacheable across changes to the app entry.
    rollupOptions: {
      output: { manualChunks: { router: ["react-router-dom"] } },
    },
  },
});
