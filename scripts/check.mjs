import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const root = new URL("../", import.meta.url).pathname;
const ignored = new Set([".git", "coverage", "dist", "node_modules", "out"]);

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (ignored.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else files.push(path);
  }
  return files;
}

function run(command, args, { quiet = false } = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
  if (!quiet && result.stdout) process.stdout.write(result.stdout);
  if (!quiet && result.stderr) process.stderr.write(result.stderr);
}

const files = await filesUnder(root);
let formattingErrors = 0;
for (const path of files) {
  const extension = extname(path);
  if (![".json", ".md", ".mjs", ".ts", ".yml", ".yaml"].includes(extension)) continue;
  const contents = await readFile(path, "utf8");
  const label = relative(root, path);
  if (contents.includes("\r")) {
    process.stderr.write(`${label}: CRLF line endings are not allowed\n`);
    formattingErrors += 1;
  }
  if (!contents.endsWith("\n")) {
    process.stderr.write(`${label}: missing final newline\n`);
    formattingErrors += 1;
  }
  const trailingLine = contents.split("\n").findIndex((line) => /[ \t]+$/.test(line));
  if (trailingLine >= 0) {
    process.stderr.write(`${label}:${trailingLine + 1}: trailing whitespace\n`);
    formattingErrors += 1;
  }
  if (extension === ".json") {
    try {
      JSON.parse(contents);
    } catch (error) {
      process.stderr.write(`${label}: invalid JSON: ${error.message}\n`);
      formattingErrors += 1;
    }
  }
}
if (formattingErrors > 0) process.exit(1);

for (const path of files.filter((file) => [".ts", ".mjs"].includes(extname(file)))) {
  run(process.execPath, ["--check", path]);
}
const { checkCommittedContracts } = await import("../src/schema.ts");
const contractProblems = await checkCommittedContracts();
if (contractProblems.length > 0) {
  for (const problem of contractProblems) process.stderr.write(`${problem}\n`);
  process.exit(1);
}
// Node expands the glob itself, so only test files run and test/support helpers do not
// appear as empty test files.
run(process.execPath, ["--test", "test/**/*.test.ts"]);
run(process.execPath, [
  "src/cli.ts",
  "evaluate",
  "examples/pr-4821.snapshot.json",
  "--policy",
  "examples/policy.json",
  "--evaluated-at",
  "2026-09-02T00:00:00.000Z",
], { quiet: true });
process.stdout.write("PASS repository checks\n");
