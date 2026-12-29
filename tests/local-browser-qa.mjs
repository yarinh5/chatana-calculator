// Run with: node tests/local-browser-qa.mjs <directory containing supabase/config.toml>
// Uses only the local public client key, even if .env points to a hosted project.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "vite";

const directory = process.argv[2];
const project =
  directory &&
  /^project_id\s*=\s*"([^"]+)"\s*$/m.exec(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )?.[1];
const port = new Map([
  ["wedding-os-qa", 54321],
  ["wedding-os-qa-campaign", 46321],
  ["wedding-os-qa-batch", 46321],
  ["wedding-os-qa-sync", 45321],
  ["wedding-os-qa-auth", 45321],
]).get(project);
if (!port) throw new Error("Select an isolated Wedding QA workspace");
const { API_URL, PUBLISHABLE_KEY } = JSON.parse(
  execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
if (API_URL !== `http://127.0.0.1:${port}` || !PUBLISHABLE_KEY?.startsWith("sb_publishable_")) {
  throw new Error("Expected the loopback QA API and a local publishable key");
}
const server = await createServer({
  envFile: false,
  define: {
    "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(API_URL),
    "import.meta.env.VITE_ADVISOR_REVIEW_QA": JSON.stringify(
      process.argv.includes("--advisor-review") && project === "wedding-os-qa" ? "true" : "false",
    ),
    "import.meta.env.VITE_CAMPAIGN_REVIEW_QA": JSON.stringify(
      process.argv.includes("--campaign-review") ? "true" : "false",
    ),
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify(PUBLISHABLE_KEY),
  },
  mode: "qa",
  cacheDir: "node_modules/.vite-wedding-qa",
  server: { host: "127.0.0.1", port: 8097, strictPort: true },
});
await server.listen();
server.printUrls();
