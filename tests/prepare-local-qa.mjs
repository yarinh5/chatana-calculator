// Prepare the disposable stack for tests/local-browser-qa.mjs and --realtime.
// Pass --confirmation for the isolated account, invitation and recovery tests.
// Print only its directory. Never link, start, reset or stop any Supabase project here.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../supabase/", import.meta.url));
const confirmation = process.argv.includes("--confirmation");
const project = confirmation ? "wedding-os-qa-auth" : "wedding-os-qa-sync";
const workspace = mkdtempSync(join(tmpdir(), project + "-"));
const destination = join(workspace, "supabase");
mkdirSync(join(destination, "migrations"), { recursive: true });

// roles.sql changes default privileges, so it must be present BEFORE bootstrap.
// Do not copy the linked config, .temp, seeds, pending SQL, functions or .env.
copyFileSync(join(source, "roles.sql"), join(destination, "roles.sql"));
for (const entry of readdirSync(join(source, "migrations"), { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".sql"))
    copyFileSync(
      join(source, "migrations", entry.name),
      join(destination, "migrations", entry.name),
    );
}
writeFileSync(
  join(destination, "config.toml"),
  `project_id = "${project}"
[api]
port = 45321
[db]
port = 45322
shadow_port = 45320
[inbucket]
port = 45324
smtp_port = 45325
pop3_port = 45326
[studio]
enabled = false
[analytics]
enabled = false
[db.seed]
enabled = false
` +
    (confirmation
      ? `[auth]
site_url = "http://127.0.0.1:8097"
additional_redirect_urls = ["http://127.0.0.1:8097/reset-password", "http://127.0.0.1:8097/workspace/join/*"]
[auth.email]
enable_confirmations = true
[auth.rate_limit]
email_sent = 100
`
      : ""),
);
console.log(workspace);
