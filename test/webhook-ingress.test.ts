import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../src/canonical.ts";
import { GitHubWebhookIngress } from "../src/ingress/github-webhook.ts";
import { SqliteDeliveryJournal, deliveryKey } from "../src/ingress/journal.ts";
import {
  CURRENT_SECRET,
  DELIVERY_A,
  DELIVERY_B,
  DELIVERY_C,
  DELIVERY_D,
  PAYLOAD_SENTINEL,
  PREVIOUS_SECRET,
  RETIRED_SECRET,
  delivery,
  fixtureBytes,
  harness,
} from "./support/webhooks.ts";

const opened = fixtureBytes("pull-request-opened.json");
const synchronize = fixtureBytes("pull-request-synchronize.json");
const labeledLate = fixtureBytes("pull-request-labeled-late.json");
const KEY_A = deliveryKey("77", "9001", DELIVERY_A);

test("a valid delivery is journaled with its untouched bytes and queued as one job", () => {
  const { ingress, journal } = harness();
  const response = ingress.receive(delivery(opened));

  assert.equal(response.status, 202);
  assert.equal(response.outcome, "accepted");
  assert.equal(response.deliveryKey, KEY_A);
  assert.deepEqual(JSON.parse(response.body), { outcome: "accepted", message: "queued" });

  const stored = journal.get(KEY_A);
  assert.equal(stored?.installationId, "77");
  assert.equal(stored?.repositoryId, "9001");
  assert.equal(stored?.event, "pull_request");
  assert.equal(stored?.action, "opened");
  assert.equal(stored?.keyId, "current");
  assert.equal(stored?.bodyDigest, sha256(opened));
  assert.equal(stored?.bodyBytes, opened.byteLength);
  assert.equal(stored?.subjectKey, "9001:pull_request:42");
  assert.equal(stored?.ordering, "in_order");
  assert.equal(stored?.attempts, 1);
  assert.equal(stored?.jobState, "queued");
  assert.deepEqual(journal.payload(sha256(opened)), opened);
});

test("forged, missing, and malformed signatures are rejected and nothing is journaled", () => {
  const { ingress, journal } = harness();
  const cases = [
    { options: { secret: RETIRED_SECRET }, reason: "invalid_signature" },
    { options: { secret: null }, reason: "missing_signature" },
    { options: { signature: "sha256=not-hex" }, reason: "malformed_signature" },
  ] as const;

  for (const item of cases) {
    const response = ingress.receive(delivery(opened, item.options));
    assert.equal(response.status, 401, item.reason);
    assert.equal(response.reason, item.reason);
  }
  assert.equal(journal.get(KEY_A), undefined);
  assert.equal(journal.claimNextJob("2026-12-01T10:01:00.000Z"), undefined);
});

test("a signed body that is not a JSON object is rejected after verification", () => {
  const { ingress, journal, logs } = harness();
  const malformed = fixtureBytes("malformed-body.txt");
  const array = new TextEncoder().encode("[1,2,3]");

  const first = ingress.receive(delivery(malformed));
  const second = ingress.receive(delivery(array, { deliveryId: DELIVERY_B }));

  assert.equal(first.status, 400);
  assert.equal(first.reason, "malformed_payload");
  assert.equal(second.reason, "malformed_payload");
  assert.equal(logs[0]?.keyId, "current", "the signature was verified before parsing");
  assert.equal(journal.claimNextJob("2026-12-01T10:01:00.000Z"), undefined);
});

test("header and transport defects are rejected with specific reasons", () => {
  const { ingress } = harness([CURRENT_SECRET], ":memory:", 1024);
  const cases = [
    { request: delivery(opened, { method: "GET" }), status: 405, reason: "method_not_allowed" },
    { request: delivery(new Uint8Array(1025)), status: 413, reason: "payload_too_large" },
    { request: delivery(opened, { contentType: "application/x-www-form-urlencoded" }), status: 415, reason: "unsupported_media_type" },
    { request: delivery(opened, { event: "" }), status: 400, reason: "missing_event" },
    { request: delivery(opened, { event: "Pull-Request" }), status: 400, reason: "malformed_event" },
    { request: delivery(opened, { deliveryId: "" }), status: 400, reason: "missing_delivery_id" },
    { request: delivery(opened, { deliveryId: "../../etc" }), status: 400, reason: "malformed_delivery_id" },
  ] as const;

  for (const item of cases) {
    const response = ingress.receive(item.request);
    assert.equal(response.status, item.status, item.reason);
    assert.equal(response.reason, item.reason);
    assert.equal(response.outcome, "rejected");
  }

  const withCharset = ingress.receive(delivery(new TextEncoder().encode("{}"), {
    contentType: "application/json; charset=utf-8",
  }));
  assert.equal(withCharset.status, 202);
});

test("a redelivery of the same delivery id produces no second job", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  const replay = ingress.receive(delivery(opened, { receivedAt: "2026-12-01T11:00:00.000Z" }));

  assert.equal(replay.status, 200);
  assert.equal(replay.outcome, "redelivered");
  assert.equal(journal.get(KEY_A)?.attempts, 2);
  assert.equal(journal.get(KEY_A)?.lastReceivedAt, "2026-12-01T11:00:00.000Z");

  const job = journal.claimNextJob("2026-12-01T11:01:00.000Z");
  assert.equal(job?.delivery.deliveryKey, KEY_A);
  assert.equal(journal.claimNextJob("2026-12-01T11:01:00.000Z"), undefined);
});

test("a captured body replayed under a new delivery id produces no second job", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  const replay = ingress.receive(delivery(opened, {
    deliveryId: DELIVERY_B,
    receivedAt: "2026-12-02T09:00:00.000Z",
  }));

  assert.equal(replay.status, 200);
  assert.equal(replay.outcome, "replayed_body");
  assert.equal(replay.deliveryKey, KEY_A);
  assert.equal(journal.get(deliveryKey("77", "9001", DELIVERY_B)), undefined);
  assert.deepEqual(journal.replays(KEY_A), [
    { deliveryId: DELIVERY_B, receivedAt: "2026-12-02T09:00:00.000Z" },
  ]);
  assert.ok(journal.claimNextJob("2026-12-02T09:01:00.000Z"));
  assert.equal(journal.claimNextJob("2026-12-02T09:01:00.000Z"), undefined);
});

test("a known delivery id with different bytes is a conflict, not a redelivery", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  const conflict = ingress.receive(delivery(synchronize));

  assert.equal(conflict.status, 409);
  assert.equal(conflict.outcome, "conflict");
  assert.equal(journal.get(KEY_A)?.bodyDigest, sha256(opened));
  assert.equal(journal.get(KEY_A)?.attempts, 1);
});

test("the same delivery id in another installation is a separate delivery", () => {
  const { ingress, journal } = harness();
  const otherInstallation = new TextEncoder().encode(
    new TextDecoder().decode(opened).replace("\"id\": 77", "\"id\": 78"),
  );
  ingress.receive(delivery(opened));
  const response = ingress.receive(delivery(otherInstallation));

  assert.equal(response.status, 202);
  assert.equal(response.deliveryKey, deliveryKey("78", "9001", DELIVERY_A));
  assert.ok(journal.get(KEY_A));
  assert.ok(journal.get(deliveryKey("78", "9001", DELIVERY_A)));
});

test("a delivery signed with the previous secret is accepted during rotation and records which secret", () => {
  const rotating = harness([CURRENT_SECRET, PREVIOUS_SECRET]);
  const accepted = rotating.ingress.receive(delivery(opened, { secret: PREVIOUS_SECRET }));
  assert.equal(accepted.status, 202);
  assert.equal(rotating.journal.get(KEY_A)?.keyId, "previous");

  const rotated = harness([CURRENT_SECRET]);
  const rejected = rotated.ingress.receive(delivery(opened, { secret: PREVIOUS_SECRET }));
  assert.equal(rejected.status, 401);
  assert.equal(rejected.reason, "invalid_signature");
});

test("ping is journaled for audit but never queued", () => {
  const { ingress, journal } = harness();
  const response = ingress.receive(delivery(fixtureBytes("ping.json"), { event: "ping" }));

  assert.equal(response.status, 202);
  assert.equal(response.outcome, "journaled");
  const stored = journal.get(deliveryKey("77", "none", DELIVERY_A));
  assert.equal(stored?.event, "ping");
  assert.equal(stored?.jobState, null);
  assert.equal(journal.claimNextJob("2026-12-01T10:01:00.000Z"), undefined);
});

test("an older subject update arriving late is marked out of order and still queued for reconciliation", () => {
  const { ingress, journal } = harness();
  assert.equal(ingress.receive(delivery(opened)).ordering, "in_order");
  assert.equal(
    ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B })).ordering,
    "in_order",
  );
  const late = ingress.receive(delivery(labeledLate, { deliveryId: DELIVERY_C }));

  assert.equal(late.status, 202);
  assert.equal(late.ordering, "out_of_order");
  const jobs = [];
  for (let job = journal.claimNextJob("2026-12-01T10:20:00.000Z"); job; job = journal.claimNextJob("2026-12-01T10:20:00.000Z")) {
    jobs.push(job.delivery.ordering);
  }
  assert.deepEqual(jobs, ["in_order", "in_order", "out_of_order"]);
});

test("the subject watermark does not move backwards after an out-of-order delivery", () => {
  const { ingress } = harness();
  ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B }));
  ingress.receive(delivery(labeledLate, { deliveryId: DELIVERY_C }));
  const stillOld = ingress.receive(delivery(opened, { deliveryId: DELIVERY_D }));

  assert.equal(stillOld.ordering, "out_of_order");
});

test("an issue comment on a pull request is ordered against the pull request", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B }));
  const comment = ingress.receive(delivery(fixtureBytes("issue-comment-on-pull-request.json"), {
    event: "issue_comment",
    deliveryId: DELIVERY_C,
  }));

  assert.equal(comment.ordering, "in_order");
  assert.equal(journal.get(deliveryKey("77", "9001", DELIVERY_C))?.subjectKey, "9001:pull_request:42");
});

test("events without a timestamped subject are explicitly unordered", () => {
  const { ingress, journal } = harness();
  const push = ingress.receive(delivery(fixtureBytes("push.json"), { event: "push" }));

  assert.equal(push.ordering, "unordered");
  assert.equal(journal.get(KEY_A)?.subjectKey, null);
  assert.equal(journal.get(KEY_A)?.action, null);
});

test("the worker receives a delivery reference and never a credential", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  const job = journal.claimNextJob("2026-12-01T10:01:00.000Z");

  assert.ok(job);
  assert.deepEqual(Object.keys(job.delivery).sort(), [
    "action",
    "bodyDigest",
    "deliveryId",
    "deliveryKey",
    "event",
    "installationId",
    "ordering",
    "provider",
    "repositoryId",
  ]);
  const serialized = JSON.stringify(job);
  for (const secret of [CURRENT_SECRET, PREVIOUS_SECRET]) {
    assert.ok(!serialized.includes(secret.value));
  }
  assert.deepEqual(journal.payload(job.delivery.bodyDigest), opened);
});

test("job transitions are explicit and a finished job is never handed out again", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B }));

  const first = journal.claimNextJob("2026-12-01T10:10:00.000Z");
  assert.equal(first?.attempts, 1);
  journal.failJob(first!, "2026-12-01T10:10:01.000Z", { reason: "rate_limited", retryAt: "2026-12-01T10:10:02.000Z" });

  const retried = journal.claimNextJob("2026-12-01T10:10:02.000Z");
  assert.equal(retried?.jobId, first?.jobId);
  assert.equal(retried?.attempts, 2);
  journal.completeJob(retried!, "2026-12-01T10:10:03.000Z", { kind: "ignored", reason: "no_pull_request_subject" });
  assert.equal(journal.get(KEY_A)?.jobState, "done");

  const second = journal.claimNextJob("2026-12-01T10:10:04.000Z");
  journal.failJob(second!, "2026-12-01T10:10:05.000Z", { reason: "permission_denied", retryAt: null });
  assert.equal(journal.get(deliveryKey("77", "9001", DELIVERY_B))?.jobState, "failed");

  assert.equal(journal.claimNextJob("2026-12-01T10:10:06.000Z"), undefined);
  assert.throws(
    () => journal.completeJob(retried!, "2026-12-01T10:10:07.000Z", { kind: "ignored", reason: "again" }),
    /is not claimed/,
  );
  assert.throws(
    () => journal.failJob({ jobId: 9999, attempts: 1 }, "2026-12-01T10:10:07.000Z", {
      reason: "rate_limited",
      retryAt: "2026-12-01T10:10:08.000Z",
    }),
    /is not claimed/,
  );
});

test("logs carry identifiers and outcomes, never secrets or payload content", () => {
  const { ingress, logs } = harness();
  ingress.receive(delivery(opened));
  ingress.receive(delivery(opened));
  ingress.receive(delivery(opened, { deliveryId: DELIVERY_B }));
  ingress.receive(delivery(synchronize));
  ingress.receive(delivery(opened, { secret: RETIRED_SECRET, deliveryId: DELIVERY_C }));
  ingress.receive(delivery(opened, { signature: `sha256=${PAYLOAD_SENTINEL}` }));
  ingress.receive(delivery(fixtureBytes("malformed-body.txt"), { deliveryId: DELIVERY_D }));
  ingress.receive(delivery(fixtureBytes("ping.json"), { event: "ping", deliveryId: DELIVERY_D }));

  assert.deepEqual(logs.map((entry) => entry.outcome), [
    "accepted",
    "redelivered",
    "replayed_body",
    "conflict",
    "rejected",
    "rejected",
    "rejected",
    "journaled",
  ]);
  const serialized = JSON.stringify(logs);
  for (const secret of [CURRENT_SECRET, PREVIOUS_SECRET, RETIRED_SECRET]) {
    assert.ok(!serialized.includes(secret.value), `log leaked ${secret.id}`);
  }
  assert.ok(!serialized.includes(PAYLOAD_SENTINEL), "log leaked payload content");
  assert.ok(!serialized.includes("example/renderer"), "log leaked repository name");
  for (const entry of logs) {
    assert.deepEqual(
      Object.keys(entry).filter((key) => ![
        "outcome",
        "status",
        "reason",
        "deliveryId",
        "event",
        "keyId",
        "bodyDigest",
        "bodyBytes",
        "ordering",
      ].includes(key)),
      [],
    );
  }
});

test("a journal failure returns 503 so the delivery is not silently acknowledged", () => {
  const { ingress, journal, logs } = harness();
  journal.close();
  const response = ingress.receive(delivery(opened));

  assert.equal(response.status, 503);
  assert.equal(response.outcome, "unavailable");
  assert.equal(logs.at(-1)?.outcome, "unavailable");
});

test("a failure inside the journal transaction rolls back every write of that delivery", () => {
  const directory = mkdtempSync(join(tmpdir(), "maintainer-trace-journal-"));
  const location = join(directory, "deliveries.sqlite");
  const counts = (db: DatabaseSync) =>
    Object.fromEntries(
      ["payloads", "deliveries", "subject_watermarks", "jobs"].map((table) => [
        table,
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
      ]),
    );
  try {
    const { ingress, journal, logs } = harness([CURRENT_SECRET], location);
    // A second connection to the same file makes the job insert fail. The payload,
    // delivery, and watermark writes run before it inside the same transaction.
    const raw = new DatabaseSync(location);
    raw.exec(`CREATE TRIGGER fail_job_insert BEFORE INSERT ON jobs
      BEGIN SELECT RAISE(ABORT, 'forced job insert failure'); END;`);

    const response = ingress.receive(delivery(opened));
    assert.equal(response.status, 503);
    assert.equal(response.outcome, "unavailable");
    assert.equal(logs.at(-1)?.outcome, "unavailable");

    // The journal's own connection would still see uncommitted writes if the
    // transaction were left open, so check through it as well as through the file.
    assert.equal(journal.get(KEY_A), undefined);
    assert.equal(journal.payload(sha256(opened)), undefined);
    assert.equal(journal.claimNextJob("2026-12-01T10:01:00.000Z"), undefined);
    assert.deepEqual(counts(raw), { payloads: 0, deliveries: 0, subject_watermarks: 0, jobs: 0 });

    // With the fault removed, the same delivery is accepted as new: no partial
    // record turns it into a redelivery, and no open transaction blocks it.
    raw.exec("DROP TRIGGER fail_job_insert");
    const retry = ingress.receive(delivery(opened));
    assert.equal(retry.status, 202);
    assert.equal(retry.outcome, "accepted");
    assert.equal(retry.ordering, "in_order");
    assert.deepEqual(counts(raw), { payloads: 1, deliveries: 1, subject_watermarks: 1, jobs: 1 });

    raw.close();
    journal.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ingress options are validated", () => {
  const journal = new SqliteDeliveryJournal(":memory:");
  assert.throws(() => new GitHubWebhookIngress({ secrets: [], journal }), /At least one webhook secret/);
  assert.throws(
    () => new GitHubWebhookIngress({ secrets: [CURRENT_SECRET], journal, maxBodyBytes: 0 }),
    /maxBodyBytes/,
  );
  const defaults = new GitHubWebhookIngress({ secrets: [CURRENT_SECRET], journal });
  assert.equal(defaults.maxBodyBytes, 25 * 1024 * 1024);
  assert.equal(defaults.receive(delivery(opened)).status, 202);
  journal.close();
});

test("the journal survives a restart and still deduplicates", () => {
  const directory = mkdtempSync(join(tmpdir(), "maintainer-trace-journal-"));
  const location = join(directory, "deliveries.sqlite");
  try {
    const first = harness([CURRENT_SECRET], location);
    first.ingress.receive(delivery(opened));
    first.journal.close();

    const second = harness([CURRENT_SECRET], location);
    const replay = second.ingress.receive(delivery(opened));
    assert.equal(replay.outcome, "redelivered");
    assert.equal(second.journal.get(KEY_A)?.attempts, 2);
    assert.deepEqual(second.journal.payload(sha256(opened)), opened);
    assert.ok(second.journal.claimNextJob("2026-12-01T10:01:00.000Z"));
    second.journal.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a journal written by an unknown schema version is refused", () => {
  const directory = mkdtempSync(join(tmpdir(), "maintainer-trace-journal-"));
  const location = join(directory, "deliveries.sqlite");
  try {
    new SqliteDeliveryJournal(location).close();
    const raw = new DatabaseSync(location);
    raw.prepare("UPDATE journal_meta SET value = '999' WHERE key = 'schema_version'").run();
    raw.close();

    assert.throws(() => new SqliteDeliveryJournal(location), /Unsupported delivery journal schema version: 999/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
