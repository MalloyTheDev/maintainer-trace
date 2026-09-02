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

async function inputs(): Promise<[ChangeSnapshot, MaintainerPolicy]> {
  return Promise.all([
    readFile(new URL("../examples/pr-4821.snapshot.json", import.meta.url), "utf8")
      .then((value) => JSON.parse(value) as ChangeSnapshot),
    readFile(new URL("../examples/policy.json", import.meta.url), "utf8")
      .then((value) => JSON.parse(value) as MaintainerPolicy),
  ]);
}

test("input validation rejects unbound change requests and all invalid threshold edges", async () => {
  const [snapshot, policy] = await inputs();
  const unbound = structuredClone(snapshot);
  delete unbound.subject.headSha;
  assert.throws(() => assertInputs(unbound, policy), /bound to baseSha and headSha/);

  assert.throws(
    () => assertInputs(snapshot, { ...policy, duplicateThresholds: { possible: -0.1, likely: 0.8 } }),
    /Duplicate thresholds/,
  );
  assert.throws(
    () => assertInputs(snapshot, { ...policy, duplicateThresholds: { possible: 0.2, likely: 1.1 } }),
    /Duplicate thresholds/,
  );
  assert.throws(() => evaluate(snapshot, policy, "not-a-date"), /evaluatedAt/);
});

test("empty semantic inputs produce bounded similarity rather than probability", async () => {
  const [snapshot] = await inputs();
  const empty = structuredClone(snapshot);
  empty.subject.title = "a and the";
  empty.files = [];
  const candidate = {
    id: "issue-empty",
    number: 1,
    type: "issue" as const,
    title: "the and a",
    url: "https://example.invalid/issues/1",
    state: "open" as const,
  };

  assert.deepEqual(duplicateSimilarity(empty, candidate), {
    score: 0.65,
    titleScore: 1,
    pathScore: 0,
  });
});

test("failed, pending, and security-sensitive checks retain independent evidence", async () => {
  const [snapshot, policy] = await inputs();
  const changed = structuredClone(snapshot);
  changed.subject.labels = ["SeCuRiTy"];
  changed.checks[0]!.state = "fail";
  changed.checks[1]!.state = "pending";
  const trace = evaluate(changed, policy, "2026-09-02T02:00:00.000Z");

  assert.equal(trace.reviewPriority.level, "high");
  assert.ok(trace.findings.some((item) => item.title === "linux checks" && item.outcome === "fail"));
  assert.ok(trace.findings.some((item) => item.title === "windows checks" && item.outcome === "unknown"));
  assert.ok(trace.findings.some((item) => item.title === "Security-sensitive label"));
  assert.ok(trace.reviewPriority.reasons.some((item) => item.summary.includes("required check failed")));
  assert.ok(trace.reviewPriority.reasons.some((item) => item.summary.includes("security label")));
});

test("low priority is an explicit policy result when no higher rule matches", async () => {
  const [snapshot, policy] = await inputs();
  const quiet = structuredClone(snapshot);
  quiet.subject.labels = undefined;
  quiet.files = [{ path: "src/internal.ts", status: "modified" }];
  quiet.checks = [];
  quiet.relatedChanges = [];
  quiet.signals = { apiChange: { value: false, evidence: [{ locator: "analyzer:api", claim: "No exported API changed" }] } };
  const noRules = structuredClone(policy);
  noRules.areas = [];
  noRules.requiredChecks = [];
  const trace = evaluate(quiet, noRules, "2026-09-02T02:00:00.000Z");

  assert.equal(trace.reviewPriority.level, "low");
  assert.ok(trace.findings.some((item) => item.title === "Priority baseline"));
  assert.ok(trace.findings.some((item) => item.title === "API surface" && item.details?.changed === false));
  assert.equal(verifyDecisionTrace(trace).length, 0);
});

test("an explicit unknown API signal with no evidence cannot look authoritative", async () => {
  const [snapshot, policy] = await inputs();
  const uncertain = structuredClone(snapshot);
  uncertain.coverage.files = "unknown";
  uncertain.coverage.omissions = ["Provider did not return changed files"];
  uncertain.signals = { apiChange: { value: null, evidence: [] } };
  uncertain.relatedChanges = [];
  const noChecks = structuredClone(policy);
  noChecks.requiredChecks = [];
  noChecks.areas.push({ name: "unmatched", pathPrefixes: ["never/"], owners: [] });
  const trace = evaluate(uncertain, noChecks, "2026-09-02T02:00:00.000Z");
  const apiClaim = trace.claims.find((item) => item.predicate === "api.surface_changed");

  assert.equal(trace.coverage.status, "unknown");
  assert.equal(apiClaim?.truthStatus, "unknown");
  assert.equal(apiClaim?.confidence.level, "low");
  assert.ok(trace.limitations.includes("The API-change signal supplied no source-level evidence"));
});

test("documentation can satisfy the API-change policy", async () => {
  const [snapshot, policy] = await inputs();
  const documented = structuredClone(snapshot);
  documented.files.push({ path: "docs/vulkan-api.md", status: "modified" });
  const trace = evaluate(documented, policy, "2026-09-02T02:00:00.000Z");

  assert.ok(trace.findings.some((item) => item.title === "Documentation" && item.outcome === "pass"));
});

test("a duplicate candidate alone produces medium attention, not high confidence theater", async () => {
  const [snapshot, policy] = await inputs();
  const duplicateOnly = structuredClone(snapshot);
  duplicateOnly.signals = { apiChange: { value: false, evidence: [{ locator: "analyzer:api", claim: "No API change" }] } };
  duplicateOnly.coverage.relatedChanges = "partial";
  duplicateOnly.coverage.omissions = ["Only open pull requests were searched"];
  const routing = structuredClone(policy);
  routing.requiredChecks = [];
  routing.priority.securityLabels = [];
  routing.duplicateThresholds.likely = 0.95;
  const trace = evaluate(duplicateOnly, routing, "2026-09-02T02:00:00.000Z");
  const duplicateClaim = trace.claims.find((item) => item.predicate === "change.duplicate_candidate");

  assert.equal(trace.reviewPriority.level, "medium");
  assert.equal(duplicateClaim?.confidence.level, "medium");
  assert.equal(duplicateClaim?.coverage.status, "partial");
});

test("trace verification reports broken uniqueness, links, auditability, and integrity", async () => {
  const [snapshot, policy] = await inputs();
  const broken = structuredClone(evaluate(snapshot, policy, "2026-09-02T02:00:00.000Z")) as DecisionTrace;
  broken.evidence.push(structuredClone(broken.evidence[0]!));
  broken.claims.push(structuredClone(broken.claims[0]!));
  broken.findings.push(structuredClone(broken.findings[0]!));
  broken.evidence[0]!.digest = "0".repeat(64);
  broken.claims[0]!.evidence = [];
  broken.claims[1]!.evidence[0]!.evidenceId = "ev-0000000000000000";
  broken.findings[0]!.claimIds = [];
  broken.findings[0]!.evidence = [];
  broken.findings[1]!.claimIds = ["cl-0000000000000000"];
  broken.findings[1]!.evidence = ["ev-0000000000000000"];
  broken.reviewPriority.claimId = "cl-0000000000000000";
  broken.reviewPriority.reasons = [{ findingId: "fn-0000000000000000", summary: "broken" }];
  broken.integrity.algorithm = "sha512" as "sha256";
  broken.integrity.decisionDigest = "0".repeat(64);
  broken.traceId = "mt-broken";

  const errors = verifyDecisionTrace(broken);
  assert.ok(errors.includes("Evidence identifiers are not unique"));
  assert.ok(errors.includes("Claim identifiers are not unique"));
  assert.ok(errors.includes("Finding identifiers are not unique"));
  assert.ok(errors.some((error) => error.includes("invalid digest")));
  assert.ok(errors.some((error) => error.includes("has no evidence")));
  assert.ok(errors.some((error) => error.includes("references missing evidence")));
  assert.ok(errors.some((error) => error.includes("is not auditable")));
  assert.ok(errors.some((error) => error.includes("references missing claim")));
  assert.ok(errors.includes("Review priority references a missing claim"));
  assert.ok(errors.some((error) => error.includes("Priority references missing finding")));
  assert.ok(errors.includes("Unsupported integrity algorithm sha512"));
  assert.ok(errors.includes("Decision digest does not match trace contents"));
  assert.ok(errors.includes("Trace identifier does not match decision digest"));
});
