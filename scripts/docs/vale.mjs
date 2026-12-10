#!/usr/bin/env node
// Runs Vale for the `prose` check. The binary is not an npm dependency: the
// @vvago/vale package downloads it in a postinstall through GitHub's REST API,
// which allows 60 unauthenticated requests an hour per IP, so shared CI runners
// failed `npm ci` with a 403. This downloads the pinned release from the plain
// release URL instead, which that limit does not cover, only when the prose
// check first runs, and verifies the SHA-256 below before it keeps anything.
//
// To bump Vale, change VALE_VERSION and take the hashes from
// https://github.com/vale-cli/vale/releases/download/v<version>/vale_<version>_checksums.txt
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VALE_VERSION = "3.30.0";

// Keyed by `${process.platform}-${process.arch}`.
export const ASSETS = {
  "linux-x64": {
    name: `vale_${VALE_VERSION}_Linux_64-bit.tar.gz`,
    sha256: "7405d6da97dc2484650a96fefad003f844ff968def2d7a816e6953f001ab4819",
  },
  "linux-arm64": {
    name: `vale_${VALE_VERSION}_Linux_arm64.tar.gz`,
    sha256: "0ca729cfa7bf51f92033c7524a1c8ec9dfe8f6636935de0dc87d8a77ff5b0584",
  },
  "darwin-x64": {
    name: `vale_${VALE_VERSION}_macOS_64-bit.tar.gz`,
    sha256: "8e2f00a4b64a211b47ec97303c15cea6ded191d83baf3d548782194fbc4523fa",
  },
  "darwin-arm64": {
    name: `vale_${VALE_VERSION}_macOS_arm64.tar.gz`,
    sha256: "c8680746aef073cbb35d84b4e56de5c0d62d03e6d8b7eb6335410c145731cfdc",
  },
  "win32-x64": {
    name: `vale_${VALE_VERSION}_Windows_64-bit.zip`,
    sha256: "83d386e01822990132e40cdaa7290f72dd06622b3198b49ebfcfc6ef915dcf6d",
  },
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DOWNLOAD_BASE = "https://github.com/vale-cli/vale/releases/download";

export function assetFor(platform = process.platform, arch = process.arch) {
  const asset = ASSETS[`${platform}-${arch}`];
  if (!asset) {
    throw new Error(
      `No Vale ${VALE_VERSION} release for ${platform}-${arch}. Supported: ${Object.keys(ASSETS).join(", ")}.`,
    );
  }
  return asset;
}

export function binaryPath(cacheDir, platform = process.platform) {
  return path.join(cacheDir, platform === "win32" ? "vale.exe" : "vale");
}

// Returns the path of the cached Vale binary, downloading and verifying it
// first when it is missing. Nothing reaches `cacheDir` unless the hash matched.
export async function ensureVale({
  cacheRoot = path.join(repoRoot, "node_modules", ".cache", "vale"),
  platform = process.platform,
  arch = process.arch,
  fetchImpl = fetch,
  baseUrl = `${DOWNLOAD_BASE}/v${VALE_VERSION}`,
  token = process.env.GITHUB_TOKEN,
} = {}) {
  const cacheDir = path.join(cacheRoot, VALE_VERSION, `${platform}-${arch}`);
  const binary = binaryPath(cacheDir, platform);
  if (existsSync(binary)) return binary;

  const asset = assetFor(platform, arch);
  const url = `${baseUrl}/${asset.name}`;
  // Sent only to the release host: fetch drops it when a redirect leaves the origin.
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const response = await fetchImpl(url, { headers, redirect: "follow" });
  if (!response.ok) throw new Error(`Downloading ${url} failed with status ${response.status}.`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== asset.sha256) {
    throw new Error(
      `Checksum mismatch for ${asset.name}: expected ${asset.sha256}, got ${actual}. Refusing to use it.`,
    );
  }

  // Extract beside the target and rename, so an interrupted run never leaves a
  // half-written binary where the cache check would trust it.
  await mkdir(path.dirname(cacheDir), { recursive: true });
  const staging = await mkdtemp(path.join(path.dirname(cacheDir), ".staging-"));
  try {
    const archivePath = path.join(staging, asset.name);
    await writeFile(archivePath, archive);
    const extracted = path.join(staging, "out");
    await mkdir(extracted);
    // System tar (bsdtar on Windows 10+ and macOS, GNU tar on Linux) reads both formats.
    const result = spawnSync("tar", ["-xf", archivePath, "-C", extracted], { encoding: "utf8" });
    if (result.error || result.status !== 0) {
      throw new Error(`Extracting ${asset.name} failed: ${result.error?.message ?? result.stderr}`);
    }
    if (!existsSync(binaryPath(extracted, platform))) {
      throw new Error(`${asset.name} did not contain ${path.basename(binary)}.`);
    }
    await rm(cacheDir, { recursive: true, force: true });
    await rename(extracted, cacheDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return binary;
}

async function main() {
  const binary = await ensureVale();
  const result = spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
