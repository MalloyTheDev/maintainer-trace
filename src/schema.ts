import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Validator, type Schema } from "@cfworker/json-schema";
import { evaluate } from "./engine.ts";
import type { ChangeSnapshot, MaintainerPolicy } from "./model.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export type ContractName = "change-snapshot" | "maintainer-policy" | "decision-trace";

const schemaFiles: Record<ContractName, string> = {
  "change-snapshot": "schemas/change-snapshot.schema.json",
  "maintainer-policy": "schemas/maintainer-policy.schema.json",
  "decision-trace": "schemas/decision-trace.schema.json",
};

export interface SchemaViolation {
  keyword: string;
  instancePath: string;
  message: string;
}

export interface NegativeFixture {
  file: string;
  contract: ContractName;
  keyword: string;
  instancePath: string;
  messageIncludes: string;
}

export const positiveFixtures: readonly { file: string; contract: ContractName }[] = [
  { file: "examples/pr-4821.snapshot.json", contract: "change-snapshot" },
  { file: "examples/policy.json", contract: "maintainer-policy" },
];

export const negativeFixtures: readonly NegativeFixture[] = [
  {
    file: "examples/invalid/missing-revision.snapshot.json",
    contract: "change-snapshot",
    keyword: "required",
    instancePath: "/subject",
    messageIncludes: "baseSha",
  },
  {
    file: "examples/invalid/invalid-coverage.snapshot.json",
    contract: "change-snapshot",
    keyword: "enum",
    instancePath: "/coverage/files",
    messageIncludes: "complete",
  },
  {
    file: "examples/invalid/unsupported-schema.snapshot.json",
    contract: "change-snapshot",
    keyword: "const",
    instancePath: "/schemaVersion",
    messageIncludes: "0.1.0",
  },
];

const validators = new Map<ContractName, Validator>();

function instancePath(location: string): string {
  if (location === "#") return "";
  return location.startsWith("#") ? location.slice(1) : location;
}

export function asJsonDocument(value: unknown): unknown {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Value is not a JSON document: ${message}`);
  }
  if (encoded === undefined) {
    throw new Error("Value is not a JSON document: undefined");
  }
  return JSON.parse(encoded) as unknown;
}

async function validatorFor(contract: ContractName): Promise<Validator> {
  const cached = validators.get(contract);
  if (cached) return cached;
  const schema = JSON.parse(await readFile(join(root, schemaFiles[contract]), "utf8")) as Schema;
  const validator = new Validator(schema, "2020-12", false);
  validators.set(contract, validator);
  return validator;
}

export async function validateContract(
  contract: ContractName,
  value: unknown,
): Promise<SchemaViolation[]> {
  const validator = await validatorFor(contract);
  const result = validator.validate(asJsonDocument(value));
  return result.errors.map((error) => ({
    keyword: error.keyword,
    instancePath: instancePath(error.instanceLocation),
    message: error.error,
  }));
}

export function matchesViolation(
  violations: readonly SchemaViolation[],
  expected: Pick<NegativeFixture, "keyword" | "instancePath" | "messageIncludes">,
): boolean {
  return violations.some((violation) =>
    violation.keyword === expected.keyword
    && violation.instancePath === expected.instancePath
    && violation.message.includes(expected.messageIncludes));
}

export function positiveFixtureProblem(
  file: string,
  contract: ContractName,
  violations: readonly SchemaViolation[],
): string | undefined {
  if (violations.length === 0) return undefined;
  return `${file}: expected a valid ${contract}, got ${formatViolations(violations)}`;
}

export function negativeFixtureProblem(
  fixture: NegativeFixture,
  violations: readonly SchemaViolation[],
): string | undefined {
  if (matchesViolation(violations, fixture)) return undefined;
  const expected = `${fixture.keyword} at ${fixture.instancePath} (${fixture.messageIncludes})`;
  return `${fixture.file}: expected ${expected}, got ${formatViolations(violations)}`;
}

export function unclassifiedFixtures(
  found: readonly string[],
  known: readonly string[],
): string[] {
  const knownSet = new Set(known);
  const foundSet = new Set(found);
  const problems: string[] = [];
  for (const file of found) {
    if (!knownSet.has(file)) {
      problems.push(`${file}: committed fixture is not classified as valid or invalid`);
    }
  }
  for (const file of known) {
    if (!foundSet.has(file)) {
      problems.push(`${file}: classified fixture is missing from examples/`);
    }
  }
  return problems;
}

async function readJson(relativePath: string): Promise<unknown> {
  return JSON.parse(await readFile(join(root, relativePath), "utf8")) as unknown;
}

async function committedExampleFiles(): Promise<string[]> {
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".json")) files.push(relative(root, path));
    }
  }
  await walk(join(root, "examples"));
  return files.sort();
}

export async function checkCommittedContracts(): Promise<string[]> {
  const problems: string[] = [];
  const known = [
    ...positiveFixtures.map((fixture) => fixture.file),
    ...negativeFixtures.map((fixture) => fixture.file),
  ];

  for (const fixture of positiveFixtures) {
    const violations = await validateContract(fixture.contract, await readJson(fixture.file));
    const problem = positiveFixtureProblem(fixture.file, fixture.contract, violations);
    if (problem) problems.push(problem);
  }

  for (const fixture of negativeFixtures) {
    const violations = await validateContract(fixture.contract, await readJson(fixture.file));
    const problem = negativeFixtureProblem(fixture, violations);
    if (problem) problems.push(problem);
  }

  const snapshot = await readJson("examples/pr-4821.snapshot.json") as ChangeSnapshot;
  const policy = await readJson("examples/policy.json") as MaintainerPolicy;
  const trace = evaluate(snapshot, policy, "2026-09-02T00:00:00.000Z");
  const traceProblem = positiveFixtureProblem(
    "generated decision trace",
    "decision-trace",
    await validateContract("decision-trace", trace),
  );
  if (traceProblem) problems.push(traceProblem);

  problems.push(...unclassifiedFixtures(await committedExampleFiles(), known));
  return problems;
}

function formatViolations(violations: readonly SchemaViolation[]): string {
  if (violations.length === 0) return "no schema violations";
  return violations
    .map((violation) => `${violation.keyword} ${violation.instancePath || "/"}: ${violation.message}`)
    .join("; ");
}
