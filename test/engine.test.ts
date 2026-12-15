import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  assertInputs,
  duplicateSimilarity,
  evaluate,
  verifyDecisionTrace,
} from "../src/engine.ts";
import type {
  ChangeSnapshot,
  DecisionTrace,
  MaintainerPolicy,
} from "../src/model.ts";

async function fixture<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(new URL(path, import.meta.url), "utf8")) as T;
}

async function inputs(): Promise<[ChangeSnapshot, MaintainerPolicy]> {
  return Promise.all([
    fixture<ChangeSnapshot>("../examples/pr-4821.snapshot.json"),
    fixture<MaintainerPolicy>("../examples/policy.json"),
  ]);
}

test("duplicate score exposes an uncalibrated deterministic similarity", async () => {
  const [snapshot] = await inputs();
  const similarity = duplicateSimilarity(snapshot, snapshot.relatedChanges[0]!);

  assert.deepEqual(similarity, { score: 0.87, titleScore: 0.8, pathScore: 1 });
});

test("evaluation produces an auditable high-priority trace", async () => {
  const [snapshot, policy] = await inputs();
  const trace = evaluate(snapshot, policy, "2026-09-02T01:00:00.000Z");

  assert.equal(trace.reviewPriority.level, "high");
  assert.equal(trace.coverage.status, "complete");
  assert.equal(verifyDecisionTrace(trace).length, 0);
  assert.ok(trace.findings.some((item) => item.title === "macos checks" && item.outcome === "unknown"));
  assert.ok(trace.findings.some((item) => item.title === "Documentation" && item.outcome === "fail"));
  assert.ok(trace.findings.some((item) => item.title === "Possible duplicate" && item.summary.includes("0.87")));
  assert.ok(trace.findings.every((item) => item.claimIds.length > 0 && item.evidence.length > 0));
  assert.ok(trace.claims.every((item) => item.evidence.length > 0));
});

test("decision identity is replayable across evaluation times", async () => {
  const [snapshot, policy] = await inputs();
  const first = evaluate(snapshot, policy, "2026-09-02T01:00:00.000Z");
  const second = evaluate(snapshot, policy, "2026-09-02T05:00:00.000Z");

  assert.notEqual(first.evaluatedAt, second.evaluatedAt);
  assert.equal(first.traceId, second.traceId);
  assert.equal(first.integrity.decisionDigest, second.integrity.decisionDigest);
});

test("tampering invalidates the trace", async () => {
  const [snapshot, policy] = await inputs();
  const trace = evaluate(snapshot, policy, "2026-09-02T01:00:00.000Z");
  const tampered = structuredClone(trace) as DecisionTrace;
  tampered.findings[0]!.summary = "Looks safe to merge.";

  const errors = verifyDecisionTrace(tampered);
  assert.ok(errors.some((error) => error.includes("invalid identifier")));
  assert.ok(errors.includes("Decision digest does not match trace contents"));
});

test("a check bound to another head SHA is unknown, never passing", async () => {
  const [snapshot, policy] = await inputs();
  const stale = structuredClone(snapshot);
  stale.checks[0]!.headSha = "3333333333333333333333333333333333333333";
  const trace = evaluate(stale, policy, "2026-09-02T01:00:00.000Z");
  const linux = trace.findings.find((item) => item.title === "linux checks");

  assert.equal(linux?.outcome, "unknown");
  assert.equal(linux?.details?.state, "stale");
  assert.ok(trace.limitations.some((item) => item.includes("Stale check evidence")));
});

test("partial changed-file coverage prevents a false missing-docs failure", async () => {
  const [snapshot, policy] = await inputs();
  const partial = structuredClone(snapshot);
  partial.coverage.files = "partial";
  partial.coverage.omissions.push("Provider file list was truncated");
  const trace = evaluate(partial, policy, "2026-09-02T01:00:00.000Z");
  const docs = trace.findings.find((item) => item.title === "Documentation");

  assert.equal(trace.coverage.status, "partial");
  assert.equal(docs?.outcome, "unknown");
});

test("missing API analysis is first-class unknown", async () => {
  const [snapshot, policy] = await inputs();
  const unknown = structuredClone(snapshot);
  delete unknown.signals;
  const trace = evaluate(unknown, policy, "2026-09-02T01:00:00.000Z");
  const api = trace.findings.find((item) => item.title === "API surface");

  assert.equal(api?.outcome, "unknown");
  assert.match(api?.summary ?? "", /Not evaluated/);
});

test("a proposed head-branch policy cannot evaluate itself", async () => {
  const [snapshot, policy] = await inputs();
  const untrusted = structuredClone(policy);
  untrusted.source.revision = snapshot.subject.headSha!;

  assert.throws(
    () => assertInputs(snapshot, untrusted),
    /proposed head policy is not trusted/,
  );
});

test("invalid schemas, dates, identifiers, and thresholds are rejected", async () => {
  const [snapshot, policy] = await inputs();
  assert.throws(() => assertInputs({ ...snapshot, schemaVersion: "9" as "0.1.0" }, policy), /Unsupported snapshot schema/);
  assert.throws(() => assertInputs(snapshot, { ...policy, schemaVersion: "9" as "0.1.0" }), /Unsupported policy schema/);
  assert.throws(() => assertInputs({ ...snapshot, observedAt: "yesterday" }, policy), /ISO-8601/);
  assert.throws(() => assertInputs({ ...snapshot, observedAt: "2026-09-02T00:00:00" }, policy), /ISO-8601/);
  assert.throws(() => assertInputs({ ...snapshot, observedAt: 1 as unknown as string }, policy), /ISO-8601/);
  assert.throws(() => assertInputs({ ...snapshot, observedAt: "2026-13-40T00:00:00Z" }, policy), /ISO-8601/);
  assert.throws(
    () => assertInputs({ ...snapshot, coverage: undefined as unknown as ChangeSnapshot["coverage"] }, policy),
    /must use complete, partial, or unknown/,
  );
  const badCoverage = structuredClone(snapshot);
  badCoverage.coverage.files = "truncated" as ChangeSnapshot["coverage"]["files"];
  assert.throws(() => assertInputs(badCoverage, policy), /coverage\.files/);
  badCoverage.coverage.files = "complete";
  badCoverage.coverage.checks = "truncated" as ChangeSnapshot["coverage"]["checks"];
  assert.throws(() => assertInputs(badCoverage, policy), /coverage\.checks/);
  badCoverage.coverage.checks = "complete";
  badCoverage.coverage.relatedChanges = "truncated" as ChangeSnapshot["coverage"]["relatedChanges"];
  assert.throws(() => assertInputs(badCoverage, policy), /coverage\.relatedChanges/);
  badCoverage.coverage.relatedChanges = "complete";
  badCoverage.coverage.omissions = [""];
  assert.throws(() => assertInputs(badCoverage, policy), /omissions/);
  badCoverage.coverage.omissions = [1 as unknown as string];
  assert.throws(() => assertInputs(badCoverage, policy), /omissions/);
  badCoverage.coverage.omissions = "missing" as unknown as string[];
  assert.throws(() => assertInputs(badCoverage, policy), /omissions/);
  assert.throws(() => assertInputs({ ...snapshot, repository: { ...snapshot.repository, slug: "" } }, policy), /identifiers/);
  assert.throws(() => assertInputs({ ...snapshot, files: null as unknown as ChangeSnapshot["files"] }, policy), /must be arrays/);
  assert.throws(
    () => assertInputs(snapshot, { ...policy, duplicateThresholds: { possible: 0.9, likely: 0.8 } }),
    /Duplicate thresholds/,
  );
});
