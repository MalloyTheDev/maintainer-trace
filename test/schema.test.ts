import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assertInputs, evaluate } from "../src/engine.ts";
import type { ChangeSnapshot, MaintainerPolicy } from "../src/model.ts";
import {
  checkCommittedContracts,
  matchesViolation,
  negativeFixtureProblem,
  negativeFixtures,
  positiveFixtureProblem,
  unclassifiedFixtures,
  validateContract,
} from "../src/schema.ts";

async function inputs(): Promise<[ChangeSnapshot, MaintainerPolicy]> {
  return Promise.all([
    readFile(new URL("../examples/pr-4821.snapshot.json", import.meta.url), "utf8")
      .then((value) => JSON.parse(value) as ChangeSnapshot),
    readFile(new URL("../examples/policy.json", import.meta.url), "utf8")
      .then((value) => JSON.parse(value) as MaintainerPolicy),
  ]);
}

test("committed fixtures and the generated decision trace satisfy their schemas", async () => {
  assert.deepEqual(await checkCommittedContracts(), []);
});

test("negative fixtures fail for the schema keyword that describes the defect", async () => {
  for (const fixture of negativeFixtures) {
    const document = JSON.parse(await readFile(new URL(`../${fixture.file}`, import.meta.url), "utf8")) as unknown;
    const violations = await validateContract(fixture.contract, document);
    assert.equal(negativeFixtureProblem(fixture, violations), undefined);
    assert.equal(matchesViolation(violations, fixture), true);
  }
});

test("schema rejects documents the runtime still evaluates, and the reverse for policy trust", async () => {
  const [snapshot, policy] = await inputs();

  const extra = structuredClone(snapshot) as ChangeSnapshot & { note?: string };
  extra.note = "not in the contract";
  const extraViolations = await validateContract("change-snapshot", extra);
  assert.equal(matchesViolation(extraViolations, {
    keyword: "additionalProperties",
    instancePath: "",
    messageIncludes: "note",
  }), true);
  const extraTrace = evaluate(extra, policy, "2026-09-02T00:00:00.000Z");
  assert.equal((await validateContract("decision-trace", extraTrace)).length, 0);

  const looseSha = structuredClone(snapshot);
  looseSha.subject.headSha = "z".repeat(40);
  assert.equal(matchesViolation(await validateContract("change-snapshot", looseSha), {
    keyword: "pattern",
    instancePath: "/subject/headSha",
    messageIncludes: "pattern",
  }), true);
  const looseTrace = evaluate(looseSha, policy, "2026-09-02T00:00:00.000Z");
  assert.equal((await validateContract("decision-trace", looseTrace)).length, 0);
  assert.equal(looseTrace.subject.headSha, looseSha.subject.headSha);

  const duplicateOmissions = structuredClone(snapshot);
  duplicateOmissions.coverage.omissions = ["same gap", "same gap"];
  assert.equal(matchesViolation(await validateContract("change-snapshot", duplicateOmissions), {
    keyword: "uniqueItems",
    instancePath: "/coverage/omissions",
    messageIncludes: "Duplicate",
  }), true);
  assert.doesNotThrow(() => assertInputs(duplicateOmissions, policy));

  const untrusted = structuredClone(policy);
  untrusted.source.revision = snapshot.subject.headSha!;
  assert.deepEqual(await validateContract("maintainer-policy", untrusted), []);
  assert.deepEqual(await validateContract("change-snapshot", snapshot), []);
  assert.throws(() => assertInputs(snapshot, untrusted), /not trusted/);
});

test("runtime rejects the same coverage, revision, and version defects the schema rejects", async () => {
  const [snapshot, policy] = await inputs();
  const missing = JSON.parse(
    await readFile(new URL("../examples/invalid/missing-revision.snapshot.json", import.meta.url), "utf8"),
  ) as ChangeSnapshot;
  const invalidCoverage = JSON.parse(
    await readFile(new URL("../examples/invalid/invalid-coverage.snapshot.json", import.meta.url), "utf8"),
  ) as ChangeSnapshot;
  const unsupported = JSON.parse(
    await readFile(new URL("../examples/invalid/unsupported-schema.snapshot.json", import.meta.url), "utf8"),
  ) as ChangeSnapshot;

  assert.throws(() => assertInputs(missing, policy), /baseSha and headSha/);
  assert.throws(() => assertInputs(invalidCoverage, policy), /coverage\.files/);
  assert.throws(() => assertInputs(unsupported, policy), /Unsupported snapshot schema/);
  assert.throws(
    () => assertInputs({ ...snapshot, observedAt: "2026-09-02T00:00:00" }, policy),
    /ISO-8601/,
  );
  const offsetless = structuredClone(snapshot);
  offsetless.observedAt = "2026-09-02T00:00:00";
  assert.equal(matchesViolation(await validateContract("change-snapshot", offsetless), {
    keyword: "format",
    instancePath: "/observedAt",
    messageIncludes: "date-time",
  }), true);
});

test("schema rejects vocabulary the runtime does not check", async () => {
  const [snapshot, policy] = await inputs();
  const snapshots: { instancePath: string; keyword: string; edit: (value: ChangeSnapshot) => void }[] = [
    { instancePath: "/provider", keyword: "enum", edit: (value) => { value.provider = "bitbucket" as never; } },
    { instancePath: "/checks/0/state", keyword: "enum", edit: (value) => { value.checks[0]!.state = "green" as never; } },
    { instancePath: "/files/0/status", keyword: "enum", edit: (value) => { value.files[0]!.status = "touched" as never; } },
    { instancePath: "/subject/number", keyword: "minimum", edit: (value) => { value.subject.number = 0; } },
  ];
  for (const { instancePath, keyword, edit } of snapshots) {
    const changed = structuredClone(snapshot);
    edit(changed);
    const violations = await validateContract("change-snapshot", changed);
    assert.equal(matchesViolation(violations, { instancePath, keyword, messageIncludes: "" }), true, instancePath);
    assert.doesNotThrow(() => assertInputs(changed, policy), instancePath);
  }

  const otherRoot = structuredClone(policy);
  otherRoot.source.trustRoot = "head_branch" as never;
  assert.equal(matchesViolation(await validateContract("maintainer-policy", otherRoot), {
    instancePath: "/source/trustRoot",
    keyword: "const",
    messageIncludes: "",
  }), true);
  assert.doesNotThrow(() => assertInputs(snapshot, otherRoot));
});

test("a check state outside the contract is never hidden by a passing record", async () => {
  const [snapshot, policy] = await inputs();
  const passing = snapshot.checks.find((check) => check.state === "pass" && check.headSha === snapshot.subject.headSha)!;
  for (const state of ["green", "constructor", "__proto__"]) {
    snapshot.checks = [passing, { ...passing, state: state as never }];
    const trace = evaluate(snapshot, policy, "2026-09-02T00:00:00.000Z");
    const finding = trace.findings.find((item) => item.title === `${passing.platform} checks`);
    assert.equal(finding?.outcome, "unknown", state);
  }
});

test("runtime rejects reversed duplicate thresholds that the schema accepts", async () => {
  const [snapshot, policy] = await inputs();
  policy.duplicateThresholds = { possible: 0.9, likely: 0.5 };
  assert.deepEqual(await validateContract("maintainer-policy", policy), []);
  assert.throws(() => assertInputs(snapshot, policy), /Duplicate thresholds/);
});

test("schema and runtime both reject a snapshot without a relatedChanges list", async () => {
  const [snapshot, policy] = await inputs();
  const { relatedChanges: _removed, ...missing } = snapshot;
  assert.equal(matchesViolation(await validateContract("change-snapshot", missing), {
    instancePath: "",
    keyword: "required",
    messageIncludes: "relatedChanges",
  }), true);
  assert.throws(() => assertInputs(missing as ChangeSnapshot, policy), /relatedChanges must be arrays/);
});

test("contract reports name the fixture and the missing or unexpected violation", () => {
  const violation = { keyword: "enum", instancePath: "/coverage/files", message: "no" };
  assert.match(
    positiveFixtureProblem("examples/policy.json", "maintainer-policy", [violation]) ?? "",
    /examples\/policy\.json: expected a valid maintainer-policy/,
  );
  assert.equal(positiveFixtureProblem("examples/policy.json", "maintainer-policy", []), undefined);
  assert.match(negativeFixtureProblem(negativeFixtures[0]!, []) ?? "", /no schema violations/);
  assert.deepEqual(unclassifiedFixtures(["examples/extra.json"], ["examples/policy.json"]), [
    "examples/extra.json: committed fixture is not classified as valid or invalid",
    "examples/policy.json: classified fixture is missing from examples/",
  ]);
});

test("schema validation refuses values that are not JSON documents", async () => {
  await assert.rejects(() => validateContract("change-snapshot", undefined), /undefined/);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await assert.rejects(() => validateContract("change-snapshot", circular), /not a JSON document/);
});
