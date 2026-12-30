import { test } from "node:test";
import assert from "node:assert/strict";
import { invitationOriginIssue } from "./invitation-origin.ts";
import { createCampaignStore } from "../../supabase/functions/_shared/rsvp-campaign-store.ts";

const service = { rpc: () => assert.fail("Checking an origin must not access the database") };

test("local and deployment-specific RSVP origins are for testing only, before any campaign operation", () => {
  for (const [kind, origins] of Object.entries({
    deployment: [
      "https://wed-calculator-abcdef123-demo-team.vercel.app",
      "https://wed-calculator-git-codex-wedding-os-offline-demo.vercel.app",
    ],
    device: [
      "http://127.0.0.1:8097",
      "https://localhost:8080",
      "https://app.localhost.",
      "https://127.5.0.1",
      "https://0.0.0.0",
      "https://[::1]",
      "https://[::ffff:7f00:1]",
    ],
    network: [
      "http://192.168.1.249:8080",
      "https://192.168.1.249:8080",
      "https://10.10.0.1",
      "https://172.16.0.1",
      "https://172.31.255.254",
      "https://169.254.0.10",
      "https://100.100.1.1",
      "https://computer",
      "https://phone.local",
      "https://[fd00::1]",
      "https://[fe80::1]",
      "https://[::ffff:c0a8:1f9]",
    ],
    insecure: [
      "http://wedding.example.test",
      "https://wedding.example.test/path",
      "https://wedding.example.test/",
      "https://wedding.example.test?redirect=1",
      "https://user@wedding.example.test",
      "https://wedding.example.test#hash",
      "https://127.1",
      "https://[::ffff:192.168.1.249]",
      "null",
    ],
  })) {
    for (const origin of origins) {
      assert.equal(invitationOriginIssue(origin), kind, origin);
      assert.throws(() => createCampaignStore(service, origin), /HTTPS campaign origin/, origin);
    }
  }
});

test("public HTTPS and names that only resemble local addresses keep working", () => {
  for (const origin of [
    "https://wed-calculator.vercel.app",
    "https://wed-calculator-qa.vercel.app.example.test",
    "https://wedding.example.test",
    "https://localhost.example.test:8443",
    "https://172.15.1.1",
    "https://172.32.0.1",
    "https://127.0.0.1.example.test",
    "https://[2606:4700:4700::1111]",
  ]) {
    assert.equal(invitationOriginIssue(origin), null, origin);
    assert.doesNotThrow(() => createCampaignStore(service, origin));
  }
});
