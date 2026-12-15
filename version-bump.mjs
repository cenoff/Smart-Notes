// Runs on `npm version <x.y.z>`: copies the new version into manifest.json
// and records it in versions.json (plugin version -> minimum Obsidian version).
import { readFileSync, writeFileSync } from "node:fs";

const version = process.env.npm_package_version;
if (!version) throw new Error("Run this through `npm version`.");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n");

const manifest = readJson("manifest.json");
const versions = readJson("versions.json");

manifest.version = version;
versions[version] = manifest.minAppVersion;

writeJson("manifest.json", manifest);
writeJson("versions.json", versions);
