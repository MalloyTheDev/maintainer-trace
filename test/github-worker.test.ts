import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../src/canonical.ts";
import { verifyDecisionTrace } from "../src/engine.ts";
import { SqliteDeliveryJournal, deliveryKey } from "../src/ingress/journal.ts";
import type { CassetteInteraction } from "../src/providers/cassette.ts";
import { TransportError } from "../src/providers/types.ts";
import { validateContract } from "../src/schema.ts";
import { GitHubDeliveryWorker, type GitHubWorkerOptions } from "../src/worker/github-worker.ts";
import {
  BASE,
  HEAD,
  INSTALLATION,
  POLICY_FILE,
  PULL_PATH,
  SUBJECT,
  contentsBody,
  duringFirstRequest,
  editedFixture,
  policyResponse,
  recordedRead,
  updateEntry,
  updatesPage,
  workerHarness,
  type WorkerHarness,
} from "./support/worker.ts";
import { CURRENT_SECRET, DELIVERY_A, DELIVERY_B, DELIVERY_C, DELIVERY_D, PAYLOAD_SENTINEL } from "./support/webhooks.ts";

const OPENED = "pull-request-opened.json";
const SYNCHRONIZE = "pull-request-synchronize.json";
const LATE = "pull-request-labeled-late.json";
const HEAD_3 = "3".repeat(40);
const HEAD_4 = "4".repeat(40);
const MINUTE = 60_000;

/** A read that the provider refuses for good, so its job fails at once. */
const refusedRead = (): CassetteInteraction[] => recordedRead({ cassette: "pull-request-permission-denied", policy: null });

/** A recorded read in which one response is replaced by a failure. */
function failing(
  cassette: string,
  index: number,
  response: Omit<CassetteInteraction, "path">,
  policy: CassetteInteraction | null = null,
): CassetteInteraction[] {
  const interactions = recordedRead({ cassette, policy });
  interactions[index] = { path: interactions[index]!.path, ...response };
  return interactions;
}

const lastLog = (harness: WorkerHarness) => harness.logs.at(-1);

/** Reconciles while the provider reports no recent updates, and returns how many signal jobs were queued. */
async function reconcileSignals(harness: WorkerHarness): Promise<number> {
  harness.play([updatesPage([])]);
  const report = await harness.worker.reconcile();
  assert.equal(report.missedUpdates, 0);
  assert.equal(report.incompleteRepositories, 0);
  return report.signals;
}

async function withDirectory(work: (location: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "maintainer-trace-worker-"));
  try {
    await work(join(directory, "deliveries.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Deliveries to traces

test("a signed delivery becomes a stored, verifiable trace bound to the provider's revisions", async () => {
  const h = workerHarness();
  // The payload says head 2222; the provider says 3333 by the time it is read.
  h.receive(OPENED);
  h.clock.set("2026-12-01T10:01:00.000Z");
  h.play(recordedRead({ headSha: HEAD_3 }));
  assert.equal(await h.worker.processNext(), true);

  const [analysis, ...others] = h.analyses();
  assert.ok(analysis);
  assert.deepEqual(others, []);
  assert.equal(analysis.outcome, "evaluated");
  assert.equal(analysis.observedAt, "2026-12-01T10:01:00.000Z");
  assert.equal(analysis.subjectUpdatedAt, "2026-12-01T10:00:00.000Z");
  assert.equal(analysis.repositoryId, "9001");
  assert.equal(analysis.policyProblem, null);
  assert.equal(analysis.snapshot.subject.headSha, HEAD_3);
  assert.equal(analysis.snapshot.subject.baseSha, BASE);
  assert.equal(analysis.policy?.source.revision, BASE);

  const trace = analysis.trace!;
  assert.equal(trace.subject.headSha, HEAD_3);
  assert.equal(trace.subject.baseSha, BASE);
  assert.deepEqual(verifyDecisionTrace(trace), []);
  assert.deepEqual(await validateContract("change-snapshot", analysis.snapshot), []);
  assert.deepEqual(await validateContract("maintainer-policy", analysis.policy), []);
  assert.deepEqual(await validateContract("decision-trace", trace), []);

  assert.deepEqual(h.logs, [{
    outcome: "analyzed",
    jobId: analysis.jobId,
    kind: "delivery",
    trigger: "delivery",
    attempts: 1,
    reason: "evaluated",
    traceId: trace.traceId,
  }]);
  assert.deepEqual(h.asked, [INSTALLATION]);
  assert.equal(h.journal.job(analysis.jobId)?.state, "done");
  assert.equal(await h.worker.processNext(), false);
  h.assertAllPlayed();
});

test("events without a pull request are ignored without asking the provider", async () => {
  const h = workerHarness();
  h.receive("push.json", { event: "push" });
  h.receive(editedFixture("issue-comment-on-pull-request.json", [
    ",\n    \"pull_request\": { \"url\": \"https://api.github.invalid/repos/example/renderer/pulls/42\" }",
    "",
  ]), { event: "issue_comment", deliveryId: DELIVERY_B });
  assert.equal(await h.drain(), 2);
  assert.deepEqual(h.asked, []);
  assert.deepEqual(h.logs.map((entry) => [entry.outcome, entry.reason]), [
    ["ignored", "no_pull_request_subject"],
    ["ignored", "no_pull_request_subject"],
  ]);
  assert.equal(h.journal.get(deliveryKey("77", "9001", DELIVERY_B))?.subjectKey, "9001:issue:42");
  assert.equal(h.journal.get(deliveryKey("77", "9001", DELIVERY_B))?.jobState, "done");
});

test("a comment on a pull request is analyzed as that pull request", async () => {
  const h = workerHarness();
  h.receive("issue-comment-on-pull-request.json", { event: "issue_comment" });
  h.play(recordedRead());
  await h.drain();
  assert.equal(h.analyses().length, 1);
});

// Provider failures

const PULL_FAILURES: { reason: string; retry: boolean; read: CassetteInteraction[] }[] = [
  { reason: "provider_unreachable", retry: true, read: recordedRead({ cassette: "unreachable", policy: null }) },
  { reason: "unauthenticated", retry: true, read: recordedRead({ cassette: "unauthenticated", policy: null }) },
  { reason: "rate_limited", retry: true, read: recordedRead({ cassette: "rate-limited", policy: null }) },
  { reason: "provider_error", retry: true, read: [{ path: PULL_PATH, status: 502, bodyText: "bad gateway" }] },
  { reason: "malformed_response", retry: true, read: recordedRead({ cassette: "malformed-pull-request", policy: null }) },
  { reason: "permission_denied", retry: false, read: refusedRead() },
  { reason: "installation_suspended", retry: false, read: recordedRead({ cassette: "installation-suspended", policy: null }) },
  { reason: "not_found_or_no_access", retry: false, read: recordedRead({ cassette: "not-found-or-hidden", policy: null }) },
];

for (const { reason, retry, read } of PULL_FAILURES) {
  test(`a pull request read that ends in ${reason} is ${retry ? "tried again" : "failed for good"}`, async () => {
    const h = workerHarness();
    h.receive(OPENED);
    h.play(read);
    assert.equal(await h.worker.processNext(), true);
    assert.equal(lastLog(h)?.outcome, retry ? "retry_scheduled" : "failed");
    assert.equal(lastLog(h)?.reason, reason);
    assert.equal(h.journal.job(1)?.state, retry ? "queued" : "failed");
    assert.equal(h.journal.job(1)?.lastReason, reason);
    assert.deepEqual(h.analyses(), []);
    h.assertAllPlayed();

    h.clock.advance(MINUTE);
    if (retry) h.play(recordedRead());
    assert.equal(await h.worker.processNext(), retry);
    assert.equal(h.analyses().length, retry ? 1 : 0);
    h.assertAllPlayed();
  });
}

test("a policy that cannot be read stops the job and stores no analysis", async () => {
  const failures: [Partial<CassetteInteraction>, string, string][] = [
    [{ status: 403, body: { message: "Resource not accessible by integration" } }, "policy_permission_denied", "failed"],
    [{ status: 500, body: {} }, "policy_provider_error", "retry_scheduled"],
    [{ status: 200, bodyText: "not json" }, "policy_malformed_response", "retry_scheduled"],
  ];
  for (const [response, reason, outcome] of failures) {
    const h = workerHarness();
    h.receive(OPENED);
    h.play(recordedRead({ policy: policyResponse(response) }));
    await h.worker.processNext();
    assert.equal(lastLog(h)?.outcome, outcome, reason);
    assert.equal(lastLog(h)?.reason, reason);
    assert.deepEqual(h.analyses(), []);
    h.assertAllPlayed();
  }
});

test("each retry waits twice as long up to the cap, and the last attempt fails the job", async () => {
  const h = workerHarness({ retryDelayMs: 1000, maxRetryDelayMs: 3000, maxAttempts: 5 });
  h.receive(OPENED);
  const delays: number[] = [];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    h.play(recordedRead({ cassette: "rate-limited", policy: null }));
    assert.equal(await h.worker.processNext(), true, `attempt ${attempt}`);
    const job = h.journal.job(1)!;
    assert.equal(job.attempts, attempt);
    if (job.state !== "queued") break;
    const delay = Date.parse(job.availableAt) - h.clock.now().getTime();
    delays.push(delay);
    h.clock.advance(delay - 1);
    assert.equal(await h.worker.processNext(), false, "not before its time");
    h.clock.advance(1);
  }
  assert.deepEqual(delays, [1000, 2000, 3000, 3000]);
  assert.equal(h.journal.job(1)?.state, "failed");
  assert.equal(h.journal.job(1)?.lastReason, "rate_limited");
  assert.equal(lastLog(h)?.outcome, "failed");
  h.clock.advance(24 * 60 * MINUTE);
  assert.equal(await h.worker.processNext(), false);
  h.assertAllPlayed();
});

test("a repository whose name now belongs to another repository is not analyzed", async () => {
  const h = workerHarness();
  h.receive(editedFixture(OPENED, ["\"id\": 9001", "\"id\": 9002"]));
  h.play(recordedRead({ policy: null }));
  await h.worker.processNext();
  assert.equal(lastLog(h)?.outcome, "failed");
  assert.equal(lastLog(h)?.reason, "repository_mismatch");
  assert.deepEqual(h.journal.analyses(INSTALLATION, "9002:pull_request:42"), []);
  h.assertAllPlayed();
});

test("a stored payload that was changed or removed is not trusted for the repository name", async () => {
  await withDirectory(async (location) => {
    const h = workerHarness({}, { location });
    h.receive(OPENED);
    h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
    const raw = new DatabaseSync(location, { enableForeignKeyConstraints: false });
    const swapped = editedFixture(OPENED, ["example/renderer", "attacker/renderer"]);
    raw.prepare("UPDATE payloads SET body = ? WHERE digest = (SELECT body_digest FROM deliveries WHERE delivery_id = ?)")
      .run(swapped, DELIVERY_A);
    raw.prepare("DELETE FROM payloads WHERE digest = (SELECT body_digest FROM deliveries WHERE delivery_id = ?)")
      .run(DELIVERY_B);
    raw.close();

    assert.equal(await h.drain(), 2);
    assert.deepEqual(h.logs.map((entry) => [entry.outcome, entry.reason]), [
      ["failed", "delivery_unreadable"],
      ["failed", "delivery_unreadable"],
    ]);
    assert.deepEqual(h.asked, [], "no request was made with the changed name");
    h.journal.close();
  });
});

test("a delivery without a usable repository name fails without a provider request", async () => {
  const name = "\"full_name\": \"example/renderer\"";
  const bodies = [
    editedFixture(OPENED, [name, "\"full_name\": null"]),
    editedFixture(OPENED, [name, "\"full_name\": \"renderer\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"/renderer\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"example/renderer/pulls\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"example/render er\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"exam?ple/renderer\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"../renderer\""]),
    editedFixture(OPENED, [name, "\"full_name\": \"example/..\""]),
    // The receiver would refuse this one, but a journal can hold bytes another writer put there.
    new TextEncoder().encode("not json"),
  ];
  for (const body of bodies) {
    const h = workerHarness();
    h.journal.record({
      record: {
        provider: "github", installationId: "77", repositoryId: "9001", deliveryId: DELIVERY_A,
        event: "pull_request", action: "opened", keyId: "current", bodyDigest: sha256(body), bodyBytes: body.byteLength,
        subjectKey: SUBJECT, subjectUpdatedAt: "2026-12-01T10:00:00Z", receivedAt: h.clock.iso(),
      },
      body,
      enqueue: true,
    });
    await h.worker.processNext();
    const label = new TextDecoder().decode(body);
    assert.equal(lastLog(h)?.outcome, "failed", label);
    assert.equal(lastLog(h)?.reason, "delivery_unreadable", label);
    assert.deepEqual(h.asked, [], label);
  }
});

// Policy outcomes

test("a missing or unusable policy stores the snapshot without a trace", async () => {
  const reversed = JSON.parse(POLICY_FILE) as { duplicateThresholds: unknown };
  reversed.duplicateThresholds = { possible: 0.9, likely: 0.5 };
  const cases: [Partial<CassetteInteraction>, string, RegExp | null][] = [
    [{ status: 404, body: { message: "Not Found" } }, "policy_not_found", null],
    [{ body: contentsBody("{}") }, "policy_invalid", /^the policy does not match its schema: required at \/$/],
    [{ body: [] }, "policy_invalid", /^the policy path is not a readable file$/],
    [{ body: contentsBody(JSON.stringify(reversed)) }, "policy_invalid", /^Duplicate thresholds must satisfy/],
  ];
  for (const [response, outcome, problem] of cases) {
    const h = workerHarness();
    h.receive(OPENED);
    h.play(recordedRead({ policy: policyResponse(response) }));
    await h.worker.processNext();
    const [analysis] = h.analyses();
    assert.equal(analysis?.outcome, outcome);
    assert.equal(analysis?.trace, null);
    assert.equal(analysis?.policy, null);
    assert.equal(analysis?.snapshot.subject.headSha, HEAD);
    assert.equal(analysis?.subjectUpdatedAt, "2026-12-01T10:00:00.000Z");
    if (problem === null) assert.equal(analysis?.policyProblem, null);
    else assert.match(analysis?.policyProblem ?? "", problem);
    assert.equal(lastLog(h)?.outcome, "analyzed");
    assert.equal(lastLog(h)?.reason, outcome);
    assert.equal(lastLog(h)?.traceId, undefined);
    assert.equal(h.journal.job(1)?.state, "done");
    h.assertAllPlayed();
  }
});

test("the policy is read from the configured path", async () => {
  const h = workerHarness({ policyPath: ".github/trace.json" });
  h.receive(OPENED);
  h.play(recordedRead({
    policy: { ...policyResponse(), path: `/repos/example/renderer/contents/.github/trace.json?ref=${BASE}` },
  }));
  await h.worker.processNext();
  assert.equal(h.analyses()[0]?.policy?.source.path, ".github/trace.json");
});

// Unexpected faults and leases

test("an unexpected error schedules a retry and logs only its class name", async () => {
  class CredentialStoreError extends Error {}
  const faults: [() => never, string][] = [
    [() => { throw new CredentialStoreError(`could not mint a token for example/renderer with ${CURRENT_SECRET.value}`); }, "CredentialStoreError"],
    [() => { throw CURRENT_SECRET.value; }, "string"],
  ];
  for (const [transportFor, error] of faults) {
    const h = workerHarness({ transportFor });
    h.receive(OPENED);
    assert.equal(await h.worker.processNext(), true);
    assert.deepEqual(h.logs, [{
      outcome: "retry_scheduled",
      jobId: 1,
      kind: "delivery",
      trigger: "delivery",
      attempts: 1,
      reason: "internal_error",
      error,
    }]);
    assert.equal(h.journal.job(1)?.lastReason, "internal_error");
  }
});

test("a worker that is slower than its lease does not overwrite the worker that took over", async () => {
  const h = workerHarness({ leaseMs: MINUTE });
  h.receive(OPENED);
  const other = h.another();
  h.play(recordedRead({ headSha: HEAD_3 }), (transport) => duringFirstRequest(transport, async () => {
    h.clock.advance(MINUTE);
    assert.equal(await other.processNext(), true);
  }));
  h.play(recordedRead({ headSha: HEAD_4 }));
  assert.equal(await h.worker.processNext(), true);

  assert.deepEqual(h.logs.map((entry) => [entry.outcome, entry.attempts, entry.count]), [
    ["claims_released", undefined, 1],
    ["analyzed", 2, undefined],
    ["lease_lost", 1, undefined],
  ]);
  assert.deepEqual(h.analyses().map((item) => item.snapshot.subject.headSha), [HEAD_4]);
  assert.equal(h.journal.job(1)?.state, "done");
  h.assertAllPlayed();
});

test("a slow worker that fails cannot requeue a job another worker finished", async () => {
  const h = workerHarness({ leaseMs: MINUTE });
  h.receive(OPENED);
  const other = h.another();
  h.play(recordedRead({ cassette: "rate-limited", policy: null }), (transport) => duringFirstRequest(transport, async () => {
    h.clock.advance(MINUTE);
    await other.processNext();
  }));
  h.play(recordedRead());
  await h.worker.processNext();
  assert.equal(lastLog(h)?.outcome, "lease_lost");
  assert.equal(h.journal.job(1)?.state, "done");
  assert.equal(await h.worker.processNext(), false);
});

test("a job whose workers keep disappearing fails after its last attempt", async () => {
  const h = workerHarness({ leaseMs: 1000, maxAttempts: 2 });
  h.receive(OPENED);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    // The claim is taken and never reported on, as after a crash.
    h.journal.releaseExpiredClaims(h.clock.iso(), { maxAttempts: 2 });
    assert.equal(h.journal.claimNextJob(h.clock.iso(), { leaseMs: 1000 })?.attempts, attempt);
    h.clock.advance(1000);
  }
  assert.equal(await h.worker.processNext(), false);
  assert.deepEqual(h.logs, [{ outcome: "claims_released", count: 1 }]);
  assert.equal(h.journal.job(1)?.state, "failed");
});

test("a journal error is not swallowed", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.play(recordedRead(), (transport) => duringFirstRequest(transport, () => h.journal.close()));
  await assert.rejects(h.worker.processNext(), /database is not open/);
  await assert.rejects(h.worker.run(new AbortController().signal), /database is not open/);
});

test("logs carry no secret, payload text, repository name, or policy text", async () => {
  const h = workerHarness({ maxAttempts: 2, leaseMs: MINUTE });
  h.receive(OPENED);
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  h.receive(LATE, { deliveryId: DELIVERY_C });
  h.receive("push.json", { event: "push", deliveryId: DELIVERY_D });
  h.play(recordedRead());
  h.play(refusedRead());
  h.play(recordedRead({ policy: policyResponse({ body: contentsBody(`{"${PAYLOAD_SENTINEL}": 1}`) }) }));
  await h.drain();
  h.receive(OPENED, { deliveryId: "b5d7f9a1-cc78-11e3-81ab-4c9367dc0958", receivedAt: "2026-12-01T10:30:00.000Z" });
  h.clock.set("2026-12-01T10:31:00.000Z");
  h.playTransport({ get: () => Promise.reject(new Error(`${CURRENT_SECRET.value} ${PAYLOAD_SENTINEL} example/renderer`)) });
  await h.worker.reconcile();
  h.playTransport({ get: () => Promise.reject(new Error(`${CURRENT_SECRET.value} ${PAYLOAD_SENTINEL} example/renderer`)) });
  await h.worker.processNext();

  assert.deepEqual(h.logs.map((entry) => entry.outcome), [
    "analyzed", "failed", "analyzed", "ignored", "sweep_incomplete", "reconciliation_queued", "retry_scheduled",
  ]);
  const serialized = JSON.stringify(h.logs);
  for (const forbidden of [CURRENT_SECRET.value, PAYLOAD_SENTINEL, "example/renderer", "renderer", "Vulkan"]) {
    assert.ok(!serialized.includes(forbidden), `log leaked ${forbidden}`);
  }
  const allowed = new Set([
    "outcome", "jobId", "kind", "trigger", "attempts", "reason", "error", "traceId", "repositoryId", "count",
  ]);
  for (const entry of h.logs) {
    assert.deepEqual(Object.keys(entry).filter((key) => !allowed.has(key)), []);
  }
});

test("worker options are validated, and a worker runs with only the required ones", async () => {
  const journal = new SqliteDeliveryJournal(":memory:");
  const required = { journal, transportFor: () => { throw new Error("unused"); } };
  const names = [
    "leaseMs", "maxAttempts", "retryDelayMs", "maxRetryDelayMs", "sweepWindowMs", "sweepMaxPages", "sweepGraceMs",
  ] as const;
  for (const name of names) {
    for (const value of [-1, 1.5, Number.NaN]) {
      assert.throws(() => new GitHubDeliveryWorker({ ...required, [name]: value }), new RegExp(`${name} must be`));
    }
  }
  assert.throws(() => new GitHubDeliveryWorker({ ...required, maxAttempts: 0 }), /maxAttempts must be a positive integer/);
  assert.doesNotThrow(() => new GitHubDeliveryWorker({ ...required, sweepGraceMs: 0 }));

  const received = workerHarness();
  received.receive("push.json", { event: "push" });
  const worker = new GitHubDeliveryWorker({ ...required, journal: received.journal });
  assert.equal(await worker.processNext(), true);
  assert.equal(received.journal.job(1)?.state, "done");
});

// Reconciliation of signals

test("an out-of-order delivery is read again and the current analysis has the provider's newest head", async () => {
  const h = workerHarness();
  h.receive(SYNCHRONIZE);
  h.clock.advance(MINUTE);
  h.play(recordedRead({ headSha: HEAD_3, updatedAt: "2026-12-01T10:05:00Z" }));
  await h.drain();

  h.clock.advance(MINUTE);
  assert.equal(h.receive(LATE, { deliveryId: DELIVERY_C }).ordering, "out_of_order");
  h.clock.advance(MINUTE);
  h.play(recordedRead({ headSha: HEAD_4, updatedAt: "2026-12-01T10:06:00Z" }));
  await h.drain();

  const [current, previous] = h.analyses();
  assert.equal(current?.snapshot.subject.headSha, HEAD_4, "not the late payload's head");
  assert.equal(current?.trace?.subject.headSha, HEAD_4);
  assert.equal(previous?.snapshot.subject.headSha, HEAD_3);
  assert.equal(await reconcileSignals(h), 0, "its own job settled it");
  h.assertAllPlayed();
});

test("an out-of-order delivery whose own job failed for good is reconciled once", async () => {
  const h = workerHarness();
  h.receive(SYNCHRONIZE);
  h.play(recordedRead());
  await h.drain();
  h.clock.advance(MINUTE);
  h.receive(LATE, { deliveryId: DELIVERY_C });
  h.play(refusedRead());
  await h.drain();
  assert.equal(h.journal.job(2)?.state, "failed");

  h.clock.advance(MINUTE);
  assert.equal(await reconcileSignals(h), 1);
  assert.deepEqual(lastLog(h), { outcome: "reconciliation_queued", count: 1 });
  assert.equal(await reconcileSignals(h), 0, "one open job is enough");
  h.play(recordedRead({ headSha: HEAD_4 }));
  assert.equal(await h.drain(), 1);
  assert.equal(lastLog(h)?.kind, "reconciliation");
  assert.equal(lastLog(h)?.trigger, "out_of_order");
  assert.equal(h.analyses()[0]?.snapshot.subject.headSha, HEAD_4);
  h.clock.advance(MINUTE);
  assert.equal(await reconcileSignals(h), 0);
  h.assertAllPlayed();
});

test("a reconciliation that itself fails for good is not queued again for the same signal", async () => {
  const h = workerHarness();
  h.receive(SYNCHRONIZE);
  h.receive(LATE, { deliveryId: DELIVERY_C });
  h.play(refusedRead());
  h.play(refusedRead());
  await h.drain();
  assert.equal(await reconcileSignals(h), 1);
  h.play(refusedRead());
  await h.drain();
  assert.equal(await reconcileSignals(h), 0);
  assert.equal(await h.worker.processNext(), false);
});

test("an outage that outlasts every retry costs one attempt per pass and loses no update", async () => {
  // A close is the hard case: it is in order, and the sweep lists open pull requests only.
  const closed = editedFixture(OPENED, ["\"opened\"", "\"closed\""], ["\"state\": \"open\"", "\"state\": \"closed\""]);
  const h = workerHarness({ maxAttempts: 2, retryDelayMs: 1000 });
  const outage = (): void => h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  h.receive(OPENED, { deliveryId: DELIVERY_B });
  h.receive(closed);
  for (let turn = 0; turn < 2; turn += 1) {
    outage();
    outage();
    assert.equal(await h.drain(), 2);
    h.clock.advance(2000);
  }
  assert.deepEqual([h.journal.job(1)?.state, h.journal.job(2)?.state], ["failed", "failed"]);

  // Still down: each pass brings back the newest job alone, for exactly one attempt.
  for (const attempts of [3, 4]) {
    outage();
    assert.deepEqual(await h.worker.reconcile(), { revived: 1, signals: 0, missedUpdates: 0, incompleteRepositories: 1 });
    outage();
    assert.equal(await h.drain(), 1);
    const { jobId, outcome, reason, attempts: used } = lastLog(h)!;
    assert.deepEqual({ jobId, outcome, reason, used }, { jobId: 2, outcome: "failed", reason: "provider_unreachable", used: attempts });
    h.clock.advance(2000);
  }

  // Back up: one read recovers the pull request and settles both jobs.
  h.play([updatesPage([])]);
  assert.equal((await h.worker.reconcile()).revived, 1);
  h.play(recordedRead());
  assert.equal(await h.drain(), 1);
  assert.equal(h.analyses().length, 1);
  h.play([updatesPage([])]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 0, incompleteRepositories: 0 });
  h.assertAllPlayed();
});

test("an update lost in an outage is revived although the pull request was analyzed before", async () => {
  const h = await analyzedHarness({ maxAttempts: 1 });
  h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  assert.equal(await h.drain(), 1);
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 1);
  h.play(recordedRead({ headSha: HEAD_3 }));
  assert.equal(await h.drain(), 1);
  assert.equal(h.analyses()[0]?.snapshot.subject.headSha, HEAD_3);
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 0);
  h.assertAllPlayed();
});

test("reads of one installation do not settle or block the jobs of another", async () => {
  const h = workerHarness({ maxAttempts: 1 });
  const other = editedFixture(OPENED, ["\"id\": 77", "\"id\": 78"]);
  for (const body of [OPENED, other]) {
    h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
    h.receive(body);
  }
  assert.equal(await h.drain(), 2);
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 2, "one job for each installation");
  h.play(recordedRead());
  assert.equal(await h.worker.processNext(), true);
  h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  assert.equal(await h.worker.processNext(), true);
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 1, "installation 78 still has no analysis");
  h.assertAllPlayed();
});

test("a revived job survives one crash, and a second one in a row is final", async () => {
  const h = workerHarness({ maxAttempts: 1, leaseMs: 1000 });
  h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  h.receive(OPENED);
  await h.drain();
  for (const revived of [1, 1, 0]) {
    assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), revived);
    // The claim is taken and never reported on, as after a crash.
    assert.equal(h.journal.claimNextJob(h.clock.iso(), { leaseMs: 1000 }) !== undefined, revived === 1);
    h.clock.advance(1000);
    h.journal.releaseExpiredClaims(h.clock.iso(), { maxAttempts: 1 });
  }
  assert.equal(h.journal.job(1)?.state, "failed");
  assert.equal(h.journal.job(1)?.lastReason, "lease_expired");
});

test("a delivery whose last read was cut short gets one more job, also when the sweep cannot see it", async () => {
  const cut = recordedRead({ cassette: "checks-unreachable" });
  const h = workerHarness({ maxAttempts: 1 });
  h.receive(OPENED);
  h.play(cut);
  h.play(cut);
  assert.equal(await h.drain(), 2);
  assert.equal(lastLog(h)?.trigger, "incomplete_read");
  assert.deepEqual(h.analyses().map((item) => item.subjectUpdatedAt), [null, null]);
  h.play([updatesPage([])]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 0, incompleteRepositories: 0 });

  // With another job open for the pull request, that job is the next read.
  const busy = workerHarness({ maxAttempts: 1 });
  busy.receive(OPENED);
  busy.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  busy.play(cut);
  busy.play(recordedRead());
  assert.equal(await busy.drain(), 2);
  assert.equal(busy.analyses().length, 2);
  busy.assertAllPlayed();
  h.assertAllPlayed();
});

test("a read cut short does not settle another delivery that ran out of attempts", async () => {
  const h = workerHarness({ maxAttempts: 1 });
  h.receive(OPENED);
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  h.play(recordedRead({ cassette: "checks-unreachable" }));
  h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  assert.equal(await h.drain(), 2);
  assert.deepEqual([h.journal.job(1)?.state, h.journal.job(2)?.state], ["done", "failed"]);
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 1);
  h.play(recordedRead());
  assert.equal(await h.drain(), 1);
  assert.equal(h.analyses()[0]?.subjectUpdatedAt, "2026-12-01T10:00:00.000Z");
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 0);
  h.assertAllPlayed();
});

test("a reconciliation job whose last read was cut short queues no further job", async () => {
  const h = await analyzedHarness({ maxAttempts: 1 });
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  h.play(recordedRead());
  await h.drain();
  h.clock.set("2026-12-01T11:00:00.000Z");
  h.play([updatesPage([updateEntry(42, "2026-12-01T10:40:00Z")])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 1);
  h.play(recordedRead({ cassette: "checks-unreachable" }));
  assert.equal(await h.drain(), 1);
  assert.equal(h.analyses()[0]?.subjectUpdatedAt, null);
  h.assertAllPlayed();
});

test("a pull request with an open job is not revived as well", async () => {
  const h = workerHarness({ maxAttempts: 1 });
  h.playTransport({ get: () => Promise.reject(new TransportError("unreachable")) });
  h.receive(OPENED);
  await h.drain();
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 0);
  h.journal.claimNextJob(h.clock.iso());
  assert.equal(h.journal.reviveExhaustedJobs(h.clock.iso()), 0);
});

test("a read cut short by an outage is retried, and a permanent gap is not", async () => {
  const limited: CassetteInteraction = {
    path: `${PULL_PATH}/files?per_page=100&page=2`,
    status: 403,
    headers: { "x-ratelimit-remaining": "0" },
    body: { message: "API rate limit exceeded" },
  };
  // The first page arrives and the second is rate limited, so the list is partial.
  const cut = recordedRead({ cassette: "empty-and-complete", policy: null });
  cut[1] = { ...cut[1]!, headers: { link: `<https://api.github.invalid/x?page=2>; rel="next"` } };
  cut.splice(2, 0, limited);
  const gaps: [CassetteInteraction[], string][] = [
    [cut, "rate_limited"],
    [recordedRead({ cassette: "checks-unreachable", policy: null }), "provider_unreachable"],
    [recordedRead({ cassette: "force-push-between-reads", policy: null }), "subject_moved"],
    [recordedRead({ cassette: "revision-recheck-unavailable", policy: null }), "provider_error"],
    [failing("empty-and-complete", 3, { status: 500, body: {} }), "provider_error"],
    [failing("empty-and-complete", 1, { status: 200, body: { unexpected: true } }), "malformed_response"],
    [failing("empty-and-complete", 1, { status: 200, headers: { link: "<nonsense>; rel=\"next\"" }, body: [] }), "malformed_response"],
    [failing("related-references", 4, { status: 503, body: {} }), "provider_error"],
  ];
  for (const [read, reason] of gaps) {
    const h = workerHarness();
    h.receive(OPENED);
    h.play(read);
    assert.equal(await h.drain(), 1);
    assert.equal(lastLog(h)?.outcome, "retry_scheduled", reason);
    assert.equal(lastLog(h)?.reason, reason);
    assert.equal(h.analyses().length, 0);
    h.clock.advance(30_000);
    h.play(recordedRead());
    assert.equal(await h.drain(), 1);
    assert.equal(h.analyses()[0]?.subjectUpdatedAt, "2026-12-01T10:00:00.000Z");
    h.assertAllPlayed();
  }

  for (const [read, collection] of [
    [recordedRead({ cassette: "checks-permission-denied" }), "checks"],
    [failing("empty-and-complete", 1, { status: 422, body: {} }, policyResponse()), "files"],
  ] as const) {
    const h = workerHarness();
    h.receive(OPENED);
    h.play(read);
    assert.equal(await h.drain(), 1);
    assert.equal(h.analyses()[0]?.snapshot.coverage[collection], "unknown");
    assert.equal(h.analyses()[0]?.subjectUpdatedAt, "2026-12-01T10:00:00.000Z", "another read would find the same gap");
    h.assertAllPlayed();
  }
});

test("a byte-identical twin that arrives after the job finished gets exactly one more read", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.play(recordedRead());
  await h.drain();
  assert.equal(await reconcileSignals(h), 0);

  h.clock.advance(MINUTE);
  assert.equal(h.receive(OPENED, { deliveryId: DELIVERY_B }).outcome, "replayed_body");
  h.clock.advance(MINUTE);
  assert.equal(await h.worker.processNext(), false, "the twin alone queues nothing");
  assert.equal(await reconcileSignals(h), 1);

  h.play(recordedRead({ headSha: HEAD_3, updatedAt: "2026-12-01T10:01:00Z" }));
  assert.equal(await h.drain(), 1);
  assert.equal(lastLog(h)?.trigger, "identical_body");
  const [current] = h.analyses();
  assert.equal(current?.snapshot.subject.headSha, HEAD_3);
  assert.deepEqual(verifyDecisionTrace(current!.trace!), []);
  assert.equal(h.journal.job(current!.jobId)?.reason, "identical_body");
  assert.equal(await reconcileSignals(h), 0);
  assert.equal(await h.worker.processNext(), false);
  h.assertAllPlayed();
});

test("a twin that arrives while the first job is queued is covered by that job", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.receive(OPENED, { deliveryId: DELIVERY_B });
  assert.equal(await reconcileSignals(h), 0, "the open job will read after the twin");
  h.play(recordedRead());
  await h.drain();
  assert.equal(await reconcileSignals(h), 0);
});

test("a twin that arrives after the first job's read began is not covered by it", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.play(recordedRead(), (transport) => duringFirstRequest(transport, async () => {
    h.clock.advance(1);
    h.receive(OPENED, { deliveryId: DELIVERY_B });
    assert.equal(h.journal.enqueueSignalReconciliations(h.clock.iso()), 0, "it waits for the open job");
  }));
  await h.drain();
  assert.equal(await reconcileSignals(h), 1);
});

test("many twins of one pull request cost one read per pass, and each pull request gets its own", async () => {
  const h = workerHarness();
  const other = editedFixture(OPENED, ["\"number\": 42", "\"number\": 43"]);
  h.receive(OPENED);
  h.receive(other, { deliveryId: DELIVERY_B });
  h.play(refusedRead());
  h.play(refusedRead().map((item) => ({ ...item, path: item.path.replace("/42", "/43") })));
  await h.drain();

  const twin = (index: number) => `c${String(index).padStart(7, "0")}-cc78-11e3-81ab-4c9367dc0958`;
  for (let index = 0; index < 6; index += 1) h.receive(OPENED, { deliveryId: twin(index) });
  for (let index = 6; index < 9; index += 1) h.receive(other, { deliveryId: twin(index) });
  h.clock.advance(MINUTE);
  assert.equal(await reconcileSignals(h), 2);
  h.play(recordedRead());
  h.play(refusedRead().map((item) => ({ ...item, path: item.path.replace("/42", "/43") })));
  assert.equal(await h.drain(), 2);
  assert.equal(await reconcileSignals(h), 0, "one read settled all the twins");
  h.assertAllPlayed();
});

test("twins of events without a pull request queue nothing", async () => {
  const h = workerHarness();
  const issue = editedFixture(OPENED, ["\"pull_request\": {", "\"issue\": {"]);
  h.receive("push.json", { event: "push" });
  h.receive("push.json", { event: "push", deliveryId: DELIVERY_B });
  h.receive(issue, { event: "issues", deliveryId: DELIVERY_C });
  h.receive(issue, { event: "issues", deliveryId: DELIVERY_D });
  assert.equal(await h.drain(), 2);
  h.clock.advance(MINUTE);
  assert.equal(await reconcileSignals(h), 0);
  assert.equal(await h.worker.processNext(), false);
});

// The sweep for missed updates

/** A harness with pull request 42 analyzed at the provider's 10:00:00 state, now half an hour later. */
async function analyzedHarness(options: Partial<GitHubWorkerOptions> = {}) {
  const h = workerHarness(options);
  h.receive(OPENED);
  h.play(recordedRead());
  await h.drain();
  h.clock.set("2026-12-01T10:30:00.000Z");
  h.logs.length = 0;
  return h;
}

test("an update whose webhook never arrived is found, read, and not queued again", async () => {
  const h = await analyzedHarness();
  const update = updateEntry(42, "2026-12-01T10:20:00Z");
  h.play([updatesPage([update])]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 1, incompleteRepositories: 0 });
  h.play([updatesPage([update])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0, "its job is still open");

  h.play(recordedRead({ headSha: HEAD_3, updatedAt: "2026-12-01T10:20:00Z" }));
  assert.equal(await h.drain(), 1);
  assert.equal(lastLog(h)?.trigger, "missed_update");
  assert.equal(h.analyses()[0]?.snapshot.subject.headSha, HEAD_3);
  assert.equal(h.analyses()[0]?.subjectUpdatedAt, "2026-12-01T10:20:00.000Z");
  h.play([updatesPage([update])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.assertAllPlayed();
});

test("a pull request that no delivery ever named is found by the sweep", async () => {
  const h = await analyzedHarness();
  h.play([updatesPage([updateEntry(43, "2026-12-01T10:20:00Z"), updateEntry(42, "2026-12-01T10:00:00Z")])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 1);
  const job = h.journal.claimNextJob(h.clock.iso());
  assert.equal(job?.subjectKey, "9001:pull_request:43");
  assert.equal(job?.reason, "missed_update");
});

test("the sweep queues nothing for a pull request whose own job is still waiting", async () => {
  const h = await analyzedHarness();
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  const update = [updatesPage([updateEntry(42, "2026-12-01T10:05:00Z")])];
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.play(recordedRead({ headSha: HEAD_3, updatedAt: "2026-12-01T10:05:00Z" }));
  assert.equal(await h.drain(), 1);
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.assertAllPlayed();
});

test("the sweep queues nothing for a pull request that is being read", async () => {
  const h = await analyzedHarness();
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  assert.ok(h.journal.claimNextJob(h.clock.iso()));
  h.play([updatesPage([updateEntry(42, "2026-12-01T10:05:00Z")])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
});

test("updates inside the grace period are left for their webhook", async () => {
  const h = await analyzedHarness({ sweepGraceMs: 5 * MINUTE });
  const update = [updatesPage([updateEntry(42, "2026-12-01T10:25:01Z")])];
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.clock.advance(1000);
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 1, "queued once the grace period is over");
});

test("the sweep looks back only as far as its window", async () => {
  const h = await analyzedHarness({ sweepWindowMs: 15 * MINUTE });
  h.play([updatesPage([
    updateEntry(43, "2026-12-01T10:15:00Z"),
    updateEntry(44, "2026-12-01T10:14:59Z"),
  ], { next: 2 })]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 1, incompleteRepositories: 0 });
  assert.equal(h.journal.claimNextJob(h.clock.iso())?.subjectKey, "9001:pull_request:43");
  h.assertAllPlayed();
});

test("a sweep that hits its page limit queues what it saw and reports the repository", async () => {
  const h = await analyzedHarness({ sweepMaxPages: 1 });
  h.play([updatesPage([updateEntry(42, "2026-12-01T10:20:00Z")], { next: 2 })]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 1, incompleteRepositories: 1 });
  assert.deepEqual(h.logs, [
    { outcome: "sweep_incomplete", repositoryId: "9001", reason: "page_limit_or_malformed_entries" },
    { outcome: "reconciliation_queued", count: 1 },
  ]);
  h.assertAllPlayed();
});

test("one repository that cannot be swept does not stop the others", async () => {
  const h = workerHarness();
  const other = (id: number, name: string) =>
    editedFixture("push.json", ["\"id\": 9001", `"id": ${id}`], ["example/renderer", name]);
  h.receive(other(9001, "example/throws"), { event: "push", deliveryId: DELIVERY_A });
  h.receive(other(9002, "example/refused"), { event: "push", deliveryId: DELIVERY_B });
  h.receive(other(9003, "example/renamed"), { event: "push", deliveryId: DELIVERY_C });
  h.receive(other(9004, "not-a-name"), { event: "push", deliveryId: DELIVERY_D });
  h.receive(other(9005, "example/works"), { event: "push", deliveryId: "b5d7f9a1-cc78-11e3-81ab-4c9367dc0958" });
  await h.drain();
  h.logs.length = 0;
  h.clock.set("2026-12-01T10:30:00.000Z");

  h.playTransport({ get: () => Promise.reject(new RangeError("bug in transport")) });
  h.play([{ ...updatesPage([], { repo: "example/refused" }), status: 403, body: {} }]);
  h.play([updatesPage([updateEntry(7, "2026-12-01T10:20:00Z", 1234)], { repo: "example/renamed" })]);
  h.play([updatesPage([updateEntry(8, "2026-12-01T10:20:00Z", 9005)], { repo: "example/works" })]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 1, incompleteRepositories: 4 });
  assert.deepEqual(h.logs, [
    { outcome: "sweep_incomplete", repositoryId: "9001", reason: "internal_error", error: "RangeError" },
    { outcome: "sweep_incomplete", repositoryId: "9002", reason: "permission_denied" },
    { outcome: "sweep_incomplete", repositoryId: "9003", reason: "repository_mismatch" },
    { outcome: "sweep_incomplete", repositoryId: "9004", reason: "delivery_unreadable" },
    { outcome: "reconciliation_queued", count: 1 },
  ]);
  assert.equal(h.journal.claimNextJob(h.clock.iso())?.subjectKey, "9005:pull_request:8");
  h.assertAllPlayed();
});

test("a sweep that throws something other than an error is still contained", async () => {
  const h = await analyzedHarness();
  h.playTransport({ get: () => Promise.reject("a string") });
  assert.equal((await h.worker.reconcile()).incompleteRepositories, 1);
  assert.equal(h.logs[0]?.error, "string");
});

test("each installation is swept with its own transport and its newest repository name", async () => {
  const h = workerHarness();
  h.receive(editedFixture("push.json", ["example/renderer", "example/old-name"]), { event: "push" });
  h.receive("push.json", { event: "push", deliveryId: DELIVERY_B });
  h.receive(editedFixture("push.json", ["\"id\": 77", "\"id\": 78"]), { event: "push", deliveryId: DELIVERY_C });
  h.receive("ping.json", { event: "ping", deliveryId: DELIVERY_D });
  await h.drain();
  h.play([updatesPage([])]);
  h.play([updatesPage([])]);
  assert.deepEqual(await h.worker.reconcile(), { revived: 0, signals: 0, missedUpdates: 0, incompleteRepositories: 0 });
  assert.deepEqual(h.asked, ["77", "78"]);
  h.assertAllPlayed();
});

test("a read whose revision moved on the last attempt is stored but does not count as current", async () => {
  const h = workerHarness({ maxAttempts: 1 });
  h.receive(OPENED);
  h.play(recordedRead({ cassette: "force-push-between-reads" }));
  h.play(recordedRead({ cassette: "force-push-between-reads" }));
  assert.equal(await h.drain(), 2, "the delivery's job and its incomplete_read job");
  const [moved] = h.analyses();
  assert.equal(moved?.snapshot.subject.headSha, HEAD_4);
  assert.equal(moved?.snapshot.coverage.files, "unknown");
  assert.equal(moved?.subjectUpdatedAt, null);
  assert.deepEqual(verifyDecisionTrace(moved!.trace!), []);

  h.clock.set("2026-12-01T10:30:00.000Z");
  const update = [updatesPage([updateEntry(42, "2026-12-01T10:00:00Z")])];
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 1);
  h.play(recordedRead({ headSha: HEAD_4 }));
  await h.drain();
  assert.equal(h.analyses()[0]?.subjectUpdatedAt, "2026-12-01T10:00:00.000Z");
  h.play(update);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.assertAllPlayed();
});

test("a read that never counts as current is repeated once per update, not on every sweep", async () => {
  for (const read of [
    recordedRead({ cassette: "checks-unreachable" }),
    recordedRead({ cassette: "revision-recheck-unavailable" }),
    recordedRead({ updatedAt: null }),
    recordedRead({ updatedAt: "recently" }),
  ]) {
    const h = workerHarness({ maxAttempts: 1 });
    h.receive(OPENED);
    h.play(read);
    h.play(read);
    assert.equal(await h.drain(), 2, "the delivery's job and its incomplete_read job");
    assert.equal(h.analyses()[0]?.subjectUpdatedAt, null);
    h.clock.set("2026-12-01T10:30:00.000Z");
    const update = [updatesPage([updateEntry(42, "2026-12-01T10:00:00Z")])];
    const queued: number[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      h.play(update);
      queued.push((await h.worker.reconcile()).missedUpdates);
      if (queued.at(-1) === 1) {
        h.play(read);
        await h.drain();
      }
    }
    assert.deepEqual(queued, [1, 0, 0]);
    h.assertAllPlayed();
  }
});

test("when two reads finish in the opposite order they started, the newer observation is current", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  const other = h.another();
  h.play(recordedRead({ updatedAt: "2026-12-01T10:00:00Z" }), (transport) => duringFirstRequest(transport, async () => {
    h.clock.advance(MINUTE);
    await other.processNext();
    h.clock.advance(MINUTE);
  }));
  h.play(recordedRead({ headSha: HEAD_3, updatedAt: "2026-12-01T10:05:00Z" }));
  await h.worker.processNext();

  const [current, older] = h.analyses();
  assert.equal(current?.snapshot.subject.headSha, HEAD_3);
  assert.equal(older?.snapshot.subject.headSha, HEAD);
  assert.ok(older!.analysisId > current!.analysisId, "the older observation was stored last");

  h.clock.set("2026-12-01T10:30:00.000Z");
  h.play([updatesPage([updateEntry(42, "2026-12-01T10:05:00Z")])]);
  assert.equal((await h.worker.reconcile()).missedUpdates, 0);
  h.assertAllPlayed();
});

// The loop

test("the loop reconciles, then works through the queue until it is stopped", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const h = workerHarness({
    logger: (event) => {
      seen.push(`${event.outcome} ${event.trigger ?? ""}`.trim());
      if (event.trigger === "missed_update") controller.abort();
    },
  });
  const seen: string[] = [];
  h.receive(OPENED);
  h.clock.set("2026-12-01T10:30:00.000Z");
  h.play([updatesPage([updateEntry(43, "2026-12-01T10:20:00Z")])]);
  h.play(recordedRead());
  h.play(refusedRead().map((item) => ({ ...item, path: item.path.replace("/42", "/43") })));
  await h.worker.run(controller.signal);
  assert.deepEqual(seen, ["reconciliation_queued", "analyzed delivery", "failed missed_update"]);
  h.assertAllPlayed();
});

test("the loop reconciles again once the interval has passed, not on every turn", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const h = workerHarness();
  h.receive("push.json", { event: "push" });
  const base = h.clock.now().getTime();
  let polls = 0;
  const sweptAtPoll: number[] = [];
  const worker = h.another({
    // Time moves by one second per idle turn, however long the turn really takes.
    now: () => new Date(base + polls * 1000),
    transportFor: () => {
      sweptAtPoll.push(polls);
      if (sweptAtPoll.length === 3) controller.abort();
      return { get: () => Promise.resolve({ status: 200, headers: {}, body: new TextEncoder().encode("[]") }) };
    },
  });
  const claim = h.journal.claimNextJob.bind(h.journal);
  h.journal.claimNextJob = (...args) => {
    const job = claim(...args);
    if (job === undefined) polls += 1;
    return job;
  };
  await worker.run(controller.signal, { pollMs: 1, reconcileMs: 10_000 });
  assert.deepEqual(sweptAtPoll, [0, 10, 20]);
});

test("the loop stops at once while it is idle", { timeout: 5000 }, async () => {
  const h = workerHarness();
  const controller = new AbortController();
  // Longer than this test may take, so only a sleep that the signal interrupts passes.
  const running = h.worker.run(controller.signal, { pollMs: 10_000 });
  setTimeout(() => controller.abort(), 10);
  await running;
});

test("the loop finishes the job in hand when it is stopped, and leaves the rest queued", { timeout: 5000 }, async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.receive(SYNCHRONIZE, { deliveryId: DELIVERY_B });
  const controller = new AbortController();
  h.play([updatesPage([])]);
  h.play(recordedRead(), (transport) => duringFirstRequest(transport, () => controller.abort()));
  await h.worker.run(controller.signal);
  assert.equal(h.journal.job(1)?.state, "done");
  assert.equal(h.journal.job(2)?.state, "queued");
  assert.equal(h.analyses().length, 1);
  h.assertAllPlayed();
});

test("a loop that is stopped while it reconciles claims no further job", { timeout: 5000 }, async () => {
  const h = workerHarness();
  h.receive(OPENED);
  const controller = new AbortController();
  h.play([updatesPage([])], (transport) => duringFirstRequest(transport, () => controller.abort()));
  await h.worker.run(controller.signal);
  assert.equal(h.journal.job(1)?.state, "queued");
  assert.equal(h.journal.job(1)?.attempts, 0);
  h.assertAllPlayed();
});

test("a loop that is stopped during a sweep does not go on to the next repository", { timeout: 5000 }, async () => {
  const h = workerHarness();
  h.receive(OPENED);
  h.receive(editedFixture(OPENED, ["\"id\": 9001", "\"id\": 9002"], ["example/renderer", "example/other"]), {
    deliveryId: DELIVERY_B,
  });
  const controller = new AbortController();
  h.play([updatesPage([])], (transport) => duringFirstRequest(transport, () => controller.abort()));
  await h.worker.run(controller.signal);
  assert.equal(h.asked.length, 1);
  h.assertAllPlayed();
});

test("a loop that is stopped before it starts does nothing", async () => {
  const h = workerHarness();
  h.receive(OPENED);
  await h.worker.run(AbortSignal.abort());
  assert.equal(h.journal.job(1)?.state, "queued");
  assert.deepEqual(h.asked, []);
});
