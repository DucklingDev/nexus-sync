#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { ReleaseChannel } from "@nexus/protocol";
import {
  buildSignedPublishPayload,
  generatePublisherKeyPair,
  loadKeyPair,
  saveKeyPair
} from "./publisher.js";

function usage(): void {
  console.log(`Nexus CLI (V0.5)

Usage:
  nexus keygen [--out <path>]
  nexus publish <plugin-dir> [--server <url>] [--secret <publish-secret>] [--key <path>] [--channel stable|dev]
  nexus rollback <plugin-id> <version> [--server <url>] [--secret <publish-secret>] [--channel stable|dev]
  nexus policy <plugin-id> <platform> <enable|disable> [--pin <version>] [--server <url>] [--secret <publish-secret>]

Environment variables:
  NEXUS_SERVER_URL      Default: http://127.0.0.1:8787
  NEXUS_PUBLISH_SECRET  Default: dev-bootstrap-secret
  NEXUS_KEY_PATH        Default: ~/.nexus-publisher-key.json`);
}

function getFlag(args: string[], name: string, fallback = ""): string {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1]!;
  }
  return fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    usage();
    return;
  }

  const defaultKeyPath = process.env.NEXUS_KEY_PATH || join(homedir(), ".nexus-publisher-key.json");
  const serverUrl = (getFlag(args, "--server", process.env.NEXUS_SERVER_URL || "http://127.0.0.1:8787")).replace(/\/+$/, "");
  const publishSecret = getFlag(args, "--secret", process.env.NEXUS_PUBLISH_SECRET || "dev-bootstrap-secret");

  if (cmd === "keygen") {
    const outPath = getFlag(args, "--out", defaultKeyPath);
    const kp = generatePublisherKeyPair();
    saveKeyPair(outPath, kp);
    console.log(`Generated Ed25519 publisher keypair at: ${outPath}`);
    console.log(`Trusted Public Key (paste into Obsidian Nexus Sync settings):`);
    console.log(kp.publicKeyHex);
    return;
  }

  if (cmd === "publish") {
    const dir = args[1];
    if (!dir) throw new Error("Missing <plugin-dir>");
    const keyPath = getFlag(args, "--key", defaultKeyPath);
    const channel = (getFlag(args, "--channel", "stable") as ReleaseChannel);
    const kp = loadKeyPair(keyPath);
    const payload = buildSignedPublishPayload(dir, kp, channel);

    const res = await fetch(`${serverUrl}/api/v1/registry/plugins/publish`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nexus-Publish-Secret": publishSecret
      },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Publish failed (${res.status}): ${text}`);
    }
    console.log(`Published ${payload.pluginId}@${payload.version} (${channel}) successfully.`);
    console.log(text);
    return;
  }

  if (cmd === "rollback") {
    const pluginId = args[1];
    const targetVersion = args[2];
    if (!pluginId || !targetVersion) throw new Error("Usage: nexus rollback <plugin-id> <version>");
    const channel = getFlag(args, "--channel", "stable");

    const res = await fetch(`${serverUrl}/api/v1/registry/plugins/${encodeURIComponent(pluginId)}/rollback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nexus-Publish-Secret": publishSecret
      },
      body: JSON.stringify({ targetVersion, channel })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Rollback failed (${res.status}): ${text}`);
    console.log(`Rolled back ${pluginId} (${channel}) to ${targetVersion}.`);
    return;
  }

  if (cmd === "policy") {
    const pluginId = args[1];
    const platform = args[2];
    const state = args[3];
    if (!pluginId || !platform || (state !== "enable" && state !== "disable")) {
      throw new Error("Usage: nexus policy <plugin-id> <platform> <enable|disable> [--pin <version>]");
    }
    const pinnedVersion = getFlag(args, "--pin", "");
    const channel = getFlag(args, "--channel", "stable");

    const res = await fetch(`${serverUrl}/api/v1/registry/plugins/${encodeURIComponent(pluginId)}/policy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nexus-Publish-Secret": publishSecret
      },
      body: JSON.stringify({
        platform,
        enabled: state === "enable",
        pinnedVersion,
        channel
      })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Set policy failed (${res.status}): ${text}`);
    console.log(`Updated policy for ${pluginId} on ${platform}: ${state}${pinnedVersion ? ` (pinned ${pinnedVersion})` : ""}`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`[nexus] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
