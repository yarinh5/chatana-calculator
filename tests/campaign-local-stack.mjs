import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function localCampaignStack(directory) {
  const project =
    directory &&
    /^project_id\s*=\s*"([^"]+)"\s*$/m.exec(
      readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
    )?.[1];
  const port = new Map([
    ["wedding-os-qa", 54321],
    ["wedding-os-qa-campaign", 46321],
    ["wedding-os-qa-batch", 46321],
  ]).get(project);
  if (!port) throw Error("Select an isolated Wedding campaign QA workspace");
  let status;
  try {
    status = JSON.parse(
      execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    throw Error("Unable to read local Supabase status");
  }
  const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = status;
  if (API_URL !== "http://127.0.0.1:" + port || !ANON_KEY || !SERVICE_ROLE_KEY)
    throw Error("Local keys required");
  return { API_URL, ANON_KEY, SERVICE_ROLE_KEY, db: "supabase_db_" + project };
}
