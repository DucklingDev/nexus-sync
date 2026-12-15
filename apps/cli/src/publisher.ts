import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PublishPluginRequest, ReleaseChannel } from "@nexus/protocol";
import { buildPluginSigningPayload } from "@nexus/shared";

export interface LocalKeyPairFile {
  publicKeyHex: string;
  privateKeyPem: string;
  createdAt: string;
}

export function generatePublisherKeyPair(): LocalKeyPairFile {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  // Raw 32-byte Ed25519 public key is the last 32 bytes of SPKI DER
  const rawPub = spki.subarray(spki.length - 32);
  return {
    publicKeyHex: rawPub.toString("hex"),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    createdAt: new Date().toISOString()
  };
}

export function saveKeyPair(keyPath: string, keyPair: LocalKeyPairFile): void {
  writeFileSync(keyPath, JSON.stringify(keyPair, null, 2), { mode: 0o600 });
}

export function loadKeyPair(keyPath: string): LocalKeyPairFile {
  return JSON.parse(readFileSync(keyPath, "utf-8")) as LocalKeyPairFile;
}

export function buildSignedPublishPayload(
  pluginDir: string,
  keyPair: LocalKeyPairFile,
  channel: ReleaseChannel = "stable"
): PublishPluginRequest {
  const root = resolve(pluginDir);
  const artifactDir = existsSync(join(root, "dist", "manifest.json")) ? join(root, "dist") : root;

  const manifestPath = join(artifactDir, "manifest.json");
  const mainJsPath = join(artifactDir, "main.js");
  const stylesPath = join(artifactDir, "styles.css");

  if (!existsSync(manifestPath) || !existsSync(mainJsPath)) {
    throw new Error(`Could not find manifest.json and main.js in ${artifactDir}`);
  }

  const manifestBytes = readFileSync(manifestPath);
  const mainJsBytes = readFileSync(mainJsPath);
  const stylesBytes = existsSync(stylesPath) ? readFileSync(stylesPath) : null;

  const manifest = JSON.parse(manifestBytes.toString("utf-8")) as {
    id: string;
    name: string;
    description?: string;
    author?: string;
    version: string;
    minAppVersion?: string;
    isDesktopOnly?: boolean;
  };

  const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
  const mainJsSha256 = sha(mainJsBytes);
  const manifestSha256 = sha(manifestBytes);
  const stylesCssSha256 = stylesBytes ? sha(stylesBytes) : undefined;

  const canonical = buildPluginSigningPayload({
    pluginId: manifest.id,
    version: manifest.version,
    channel,
    mainJsSha256,
    manifestSha256,
    stylesCssSha256
  });

  const privKey = createPrivateKey(keyPair.privateKeyPem);
  const signature = sign(null, Buffer.from(canonical), privKey).toString("hex");

  return {
    pluginId: manifest.id,
    name: manifest.name,
    description: manifest.description ?? "",
    author: manifest.author ?? "",
    version: manifest.version,
    channel,
    minAppVersion: manifest.minAppVersion ?? "1.6.0",
    isDesktopOnly: Boolean(manifest.isDesktopOnly),
    mainJsBase64: mainJsBytes.toString("base64"),
    manifestBase64: manifestBytes.toString("base64"),
    stylesCssBase64: stylesBytes ? stylesBytes.toString("base64") : undefined,
    signatureEd25519: signature,
    publicKeyEd25519: keyPair.publicKeyHex
  };
}
