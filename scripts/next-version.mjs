#!/usr/bin/env node
// The one place the release version is worked out, used by the release workflow and the PR preview.
// The manifest sets major.minor. The patch is one more than the highest existing vMAJOR.MINOR.* tag,
// or 0 when the minor has no release yet, so it restarts at 0 whenever the minor or major is bumped.
//
// Usage: git tag --list | node scripts/next-version.mjs <manifest.json> [--json]
// Tags are read from stdin, one per line; a leading "refs/tags/" is ignored.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function nextVersion(manifestVersion, tags) {
  const parts = /^(\d+)\.(\d+)\.\d+$/.exec(String(manifestVersion ?? ""));
  if (!parts) throw new Error(`Manifest version must use major.minor.patch format: ${manifestVersion}`);
  const [, major, minor] = parts;
  const tagPattern = new RegExp(`^v${major}\\.${minor}\\.(\\d+)$`);
  let latest = null;
  let latestTag = null;
  for (const raw of tags) {
    const tag = raw.replace(/^refs\/tags\//, "").trim();
    const match = tagPattern.exec(tag);
    // latestTag keeps the tag's own spelling, so a zero-padded tag is reported as it exists.
    if (match && (latest === null || Number(match[1]) > latest)) {
      latest = Number(match[1]);
      latestTag = tag;
    }
  }
  return { version: `${major}.${minor}.${latest === null ? 0 : latest + 1}`, latestTag };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [manifestPath, flag] = process.argv.slice(2);
    if (!manifestPath || (flag && flag !== "--json")) throw new Error("Usage: next-version.mjs <manifest.json> [--json]");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const tags = readFileSync(0, "utf8").split("\n").filter(Boolean);
    const result = nextVersion(manifest.version, tags);
    process.stdout.write(flag ? JSON.stringify(result) : result.version);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
