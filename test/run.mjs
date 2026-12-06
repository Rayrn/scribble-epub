import { readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const aliases = new Map([
  ["unit", "--unit"],
  ["integration", "--integration"],
  ["coverage", "--coverage"],
]);
const args = process.argv.slice(2).map((arg) => aliases.get(arg) || arg);
const allowed = new Set(["--unit", "--integration", "--coverage"]);
const unknown = args.filter((arg) => !allowed.has(arg));

if (unknown.length > 0 || args.some((arg, index) => args.indexOf(arg) !== index)) {
  console.error("Usage: node test/run.mjs [--unit | --integration] [--coverage]");
  process.exit(2);
}

if (args.includes("--unit") && args.includes("--integration")) {
  console.error("Choose either --unit or --integration; omit both to run all tests.");
  process.exit(2);
}

const selectedLayer = args.includes("--unit")
  ? "unit"
  : args.includes("--integration")
    ? "integration"
    : "all";
const coverage = args.length === 0 || args.includes("--coverage");
const layers = selectedLayer === "all" ? ["unit", "integration"] : [selectedLayer];

function findTests(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return findTests(entryPath);
      return entry.isFile() && entry.name.endsWith(".test.mjs") ? [entryPath] : [];
    });
}

const testFiles = layers.flatMap((layer) => findTests(path.join(repoRoot, "test", layer)));
if (testFiles.length === 0) {
  console.error(`No tests found for ${selectedLayer}.`);
  process.exit(1);
}

const nodeArgs = [];
// The CLI timeout applies to each test file's worker process. Keep runaway
// tests bounded while allowing the strict, multi-volume EPUB validation test
// to finish its Python XML check (normally just over 100 ms on CI).
nodeArgs.push("--test-timeout=200");
if (coverage) {
  nodeArgs.push(
    "--experimental-test-coverage",
    "--test-coverage-include=extension/**/*.js",
    "--test-coverage-include=extension/**/*.mjs",
  );
}
nodeArgs.push("--test", ...testFiles);

console.log(`Running ${selectedLayer} tests${coverage ? " with coverage" : ""}…`);
const result = spawnSync(process.execPath, nodeArgs, { cwd: repoRoot, stdio: "inherit" });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
