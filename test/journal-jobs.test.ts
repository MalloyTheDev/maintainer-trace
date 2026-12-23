import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  DEFAULT_LEASE_MS,
  LeaseLostError,
  SqliteDeliveryJournal,
  type NewAnalysis,
} from "../src/ingress/journal.ts";
import type { ChangeSnapshot } from "../src/model.ts";
import { REPLAY_DELIVERY, V1_SEEDS, keyOf, writeV1Journal } from "./support/journal-v1.ts";
import {
  CURRENT_SECRET,
  DELIVERY_A,
  DELIVERY_B,
  DELIVERY_C,
  DELIVERY_D,
  delivery,
  fixtureBytes,
  harness,
} from "./support/webhooks.ts";

const opened = fixtureBytes("pull-request-opened.json");
const synchronize = fixtureBytes("pull-request-synchronize.json");
const SUBJECT = "9001:pull_request:42";
const NOW = "2026-12-01T10:10:00.000Z";
const snapshot = JSON.parse(
  readFileSync(new URL("../examples/pr-4821.snapshot.json", import.meta.url), "utf8"),
) as ChangeSnapshot;

/** `minutes` after NOW, plus `milliseconds`. */
function at(minutes: number, milliseconds = 0): string {
  return new Date(Date.parse(NOW) + minutes * 60_000 + milliseconds).toISOString();
}

function analysis(overrides: Partial<NewAnalysis> = {}): NewAnalysis {
  return {
    outcome: "policy_not_found",
    observedAt: NOW,
    subjectUpdatedAt: "2026-12-01T10:00:00Z",
    snapshot,
    policy: null,
    trace: null,
    policyProblem: null,
    ...overrides,
  };
}

const analyzed = (overrides: Partial<NewAnalysis> = {}) => ({ kind: "analyzed" as const, analysis: analysis(overrides) });

/** A journal holding one queued job for pull request 42. */
function queued(location = ":memory:"): SqliteDeliveryJournal {
  const { ingress, journal } = harness([CURRENT_SECRET], location);
  assert.equal(ingress.receive(delivery(opened)).status, 202);
  return journal;
}

async function withFile(work: (location: string) => void | Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "maintainer-trace-jobs-"));
  try {
    await work(join(directory, "deliveries.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Every row of every table, to compare a file before and after. */
function dump(location: string): Record<string, unknown[]> {
  const db = new DatabaseSync(location);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all()]));
  } finally {
    db.close();
  }
}

test("a claim carries its start and its lease expiry", () => {
  const journal = queued();
  const claim = journal.claimNextJob(NOW, { leaseMs: 90_000 });
  assert.equal(claim?.claimedAt, NOW);
  assert.equal(claim?.leaseExpiresAt, "2026-12-01T10:11:30.000Z");
  assert.equal(claim?.attempts, 1);
  assert.equal(claim?.kind, "delivery");
  assert.equal(claim?.reason, null);
  assert.equal(claim?.subjectKey, SUBJECT);
  assert.deepEqual(journal.job(claim!.jobId), {
    jobId: claim!.jobId,
    kind: "delivery",
    reason: null,
    state: "claimed",
    attempts: 1,
    subjectKey: SUBJECT,
    availableAt: "2026-12-01T10:00:01.000Z",
    claimedAt: NOW,
    leaseExpiresAt: "2026-12-01T10:11:30.000Z",
    lastReason: null,
  });
  assert.equal(journal.job(9999), undefined);
});

test("a claim without a lease length uses the default, and an offset timestamp is stored in UTC", () => {
  const journal = queued();
  const claim = journal.claimNextJob("2026-12-01T12:10:00+02:00");
  assert.equal(claim?.claimedAt, NOW);
  assert.equal(Date.parse(claim!.leaseExpiresAt) - Date.parse(claim!.claimedAt), DEFAULT_LEASE_MS);
});

test("an expired claim returns to the queue and another worker can take it", () => {
  const journal = queued();
  const first = journal.claimNextJob(NOW, { leaseMs: 60_000 })!;

  assert.deepEqual(journal.releaseExpiredClaims(at(1, -1), { maxAttempts: 3 }), { requeued: 0, failed: 0 });
  assert.equal(journal.job(first.jobId)?.state, "claimed");
  assert.equal(journal.claimNextJob(at(1, -1)), undefined);

  assert.deepEqual(journal.releaseExpiredClaims(at(1), { maxAttempts: 3 }), { requeued: 1, failed: 0 });
  const released = journal.job(first.jobId);
  assert.equal(released?.state, "queued");
  assert.equal(released?.lastReason, "lease_expired");
  assert.equal(released?.claimedAt, null);
  assert.equal(released?.leaseExpiresAt, null);

  const second = journal.claimNextJob(at(1));
  assert.equal(second?.jobId, first.jobId);
  assert.equal(second?.attempts, 2);
});

test("an expired claim that used its last attempt fails and is not handed out again", () => {
  const journal = queued();
  const first = journal.claimNextJob(NOW, { leaseMs: 1000 })!;
  assert.deepEqual(journal.releaseExpiredClaims(at(1), { maxAttempts: 2 }), { requeued: 1, failed: 0 });
  journal.claimNextJob(at(1), { leaseMs: 1000 });

  assert.deepEqual(journal.releaseExpiredClaims(at(2), { maxAttempts: 2 }), { requeued: 0, failed: 1 });
  assert.equal(journal.job(first.jobId)?.state, "failed");
  assert.equal(journal.job(first.jobId)?.lastReason, "lease_expired");
  assert.equal(journal.claimNextJob(at(3)), undefined);
  assert.deepEqual(journal.releaseExpiredClaims(at(3), { maxAttempts: 2 }), { requeued: 0, failed: 0 });
});

test("a worker that lost its lease can neither finish nor fail the job", () => {
  const journal = queued();
  const first = journal.claimNextJob(NOW, { leaseMs: 1000 })!;
  journal.releaseExpiredClaims(at(1), { maxAttempts: 3 });

  // Requeued but not yet claimed again.
  assert.throws(() => journal.completeJob(first, at(1), analyzed()), LeaseLostError);

  // Claimed by another worker.
  const second = journal.claimNextJob(at(1))!;
  assert.throws(() => journal.completeJob(first, at(2), analyzed()), LeaseLostError);
  assert.throws(() => journal.failJob(first, at(2), { reason: "late", retryAt: null }), LeaseLostError);
  assert.deepEqual(journal.analyses("77", SUBJECT), []);
  assert.equal(journal.job(first.jobId)?.state, "claimed");
  assert.equal(journal.job(first.jobId)?.lastReason, "lease_expired");

  // The worker that holds the lease is not disturbed, and the late one stays shut out afterwards.
  journal.completeJob(second, at(2), analyzed());
  assert.throws(() => journal.completeJob(first, at(3), analyzed()), LeaseLostError);
  assert.equal(journal.analyses("77", SUBJECT).length, 1);
});

test("a job and its analysis are stored together or not at all", async () => {
  await withFile((location) => {
    const journal = queued(location);
    const claim = journal.claimNextJob(NOW)!;
    const raw = new DatabaseSync(location);
    raw.exec(`CREATE TRIGGER fail_analysis BEFORE INSERT ON analyses
      BEGIN SELECT RAISE(ABORT, 'forced analysis insert failure'); END;`);

    assert.throws(() => journal.completeJob(claim, at(1), analyzed()), /forced analysis insert failure/);
    assert.equal(journal.job(claim.jobId)?.state, "claimed");
    assert.equal(journal.job(claim.jobId)?.leaseExpiresAt, claim.leaseExpiresAt);
    assert.deepEqual(journal.analyses("77", SUBJECT), []);

    raw.exec("DROP TRIGGER fail_analysis");
    raw.close();
    journal.completeJob(claim, at(1), analyzed());
    assert.equal(journal.job(claim.jobId)?.state, "done");
    const [stored] = journal.analyses("77", SUBJECT);
    assert.deepEqual(stored, {
      ...analysis({ subjectUpdatedAt: "2026-12-01T10:00:00.000Z" }),
      analysisId: 1,
      jobId: claim.jobId,
      installationId: "77",
      repositoryId: "9001",
      subjectKey: SUBJECT,
    });
    journal.close();
  });
});

test("an analysis for a job without a subject is refused and leaves the claim in place", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(fixtureBytes("push.json"), { event: "push" }));
  const claim = journal.claimNextJob(NOW)!;
  assert.throws(() => journal.completeJob(claim, at(1), analyzed()), /has no subject to analyze/);
  assert.equal(journal.job(claim.jobId)?.state, "claimed");
  journal.completeJob(claim, at(1), { kind: "ignored", reason: "no_pull_request_subject" });
  assert.equal(journal.job(claim.jobId)?.lastReason, "no_pull_request_subject");
});

test("a retry time delays the next claim of that job but not of others", () => {
  const { ingress, journal } = harness();
  ingress.receive(delivery(opened));
  ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B }));
  const first = journal.claimNextJob(NOW)!;
  journal.failJob(first, NOW, { reason: "rate_limited", retryAt: at(5) });
  assert.equal(journal.job(first.jobId)?.state, "queued");
  assert.equal(journal.job(first.jobId)?.lastReason, "rate_limited");
  assert.equal(journal.job(first.jobId)?.availableAt, at(5));

  const other = journal.claimNextJob(NOW)!;
  assert.notEqual(other.jobId, first.jobId);
  assert.equal(journal.claimNextJob(at(5, -1)), undefined);
  const retried = journal.claimNextJob(at(5));
  assert.equal(retried?.jobId, first.jobId);
  assert.equal(retried?.attempts, 2);
});

test("the file itself refuses a second delivery with the same id and a second job for one delivery", async () => {
  await withFile((location) => {
    const { ingress, journal } = harness([CURRENT_SECRET], location);
    ingress.receive(delivery(opened));
    ingress.receive(delivery(synchronize, { deliveryId: DELIVERY_B }));
    const raw = new DatabaseSync(location);
    assert.throws(
      () => raw.exec(`UPDATE deliveries SET delivery_id = '${DELIVERY_A}' WHERE delivery_id = '${DELIVERY_B}'`),
      /UNIQUE constraint failed/,
    );
    const copyJob = (dedupeKey: string) => raw.exec(`
      INSERT INTO jobs (kind, dedupe_key, delivery_key, installation_id, repository_id, state, enqueued_at, updated_at, available_at)
      SELECT kind, ${dedupeKey}, delivery_key, installation_id, repository_id, 'queued', enqueued_at, updated_at, available_at
      FROM jobs WHERE id = 1`);
    assert.throws(() => copyJob("dedupe_key"), /UNIQUE constraint failed/);
    assert.throws(() => copyJob("'another key'"), /UNIQUE constraint failed: jobs.delivery_key/);
    raw.close();
    journal.close();
  });
});

test("lease lengths and timestamps that would break ordering are refused", () => {
  const journal = queued();
  for (const leaseMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => journal.claimNextJob(NOW, { leaseMs }), /leaseMs must be a positive integer/, String(leaseMs));
  }
  const invalid = /Journal times must be valid timestamps/;
  assert.throws(() => journal.claimNextJob("now"), invalid);
  assert.throws(() => journal.releaseExpiredClaims("", { maxAttempts: 1 }), invalid);
  assert.throws(() => journal.enqueueSignalReconciliations("later"), invalid);

  const claim = journal.claimNextJob(NOW)!;
  assert.equal(claim.attempts, 1, "a refused claim does not use up an attempt");
  assert.throws(() => journal.completeJob(claim, "soon", { kind: "ignored", reason: "x" }), invalid);
  assert.throws(() => journal.completeJob(claim, NOW, analyzed({ observedAt: "never" })), invalid);
  assert.throws(() => journal.completeJob(claim, NOW, analyzed({ subjectUpdatedAt: "never" })), invalid);
  assert.throws(() => journal.failJob(claim, NOW, { reason: "x", retryAt: "tomorrow" }), invalid);
  const stale = {
    installationId: "77",
    repositoryId: "9001",
    subjectKey: SUBJECT,
    deliveryKey: keyOf(DELIVERY_A),
    providerUpdatedAt: "recently",
  };
  assert.throws(() => journal.enqueueStaleSubject(stale, NOW), invalid);
  assert.equal(journal.job(claim.jobId)?.state, "claimed");

  const { ingress } = harness();
  assert.equal(ingress.receive(delivery(opened, { receivedAt: "yesterday" })).status, 503);
});

test("a version 1 journal keeps its jobs, and a claimed one goes back to the queue", async () => {
  await withFile((location) => {
    writeV1Journal(location);
    const { ingress, journal } = harness([CURRENT_SECRET], location);

    for (const seed of V1_SEEDS) {
      const job = journal.job(seed.jobId);
      const expected = seed.jobState === "claimed" ? "queued" : seed.jobState;
      assert.deepEqual(job, {
        jobId: seed.jobId,
        kind: "delivery",
        reason: null,
        state: expected,
        attempts: seed.jobAttempts,
        subjectKey: seed.subjectKey,
        availableAt: seed.receivedAt,
        claimedAt: null,
        leaseExpiresAt: null,
        lastReason: null,
      }, seed.jobState);
      const stored = journal.get(keyOf(seed.deliveryId));
      assert.equal(stored?.jobState, expected);
      assert.equal(stored?.ordering, seed.ordering);
      assert.deepEqual(journal.payload(stored!.bodyDigest), fixtureBytes(seed.fixture));
    }
    assert.deepEqual(journal.replays(keyOf(DELIVERY_A)), [
      { deliveryId: REPLAY_DELIVERY, receivedAt: "2026-12-01T10:08:01.000Z" },
    ]);

    // Migrated records still deduplicate, and the watermark still orders.
    assert.equal(ingress.receive(delivery(opened)).outcome, "redelivered");
    assert.equal(ingress.receive(delivery(synchronize)).outcome, "conflict");
    assert.equal(ingress.receive(delivery(opened, { deliveryId: "c6e8a0b2-cc78-11e3-81ab-4c9367dc0958" })).outcome, "replayed_body");
    const fresh = ingress.receive(delivery(fixtureBytes("issue-comment-on-pull-request.json"), {
      event: "issue_comment",
      deliveryId: "d7f9b1c3-cc78-11e3-81ab-4c9367dc0958",
    }));
    assert.equal(fresh.ordering, "in_order");

    const claims = [];
    for (let job = journal.claimNextJob(NOW); job; job = journal.claimNextJob(NOW)) claims.push(job);
    assert.deepEqual(claims.map((job) => [job.jobId, job.attempts]), [[5, 3], [9, 1], [10, 1]]);
    journal.close();
  });
});

test("signals that version 1 only recorded are reconciled after the migration", async () => {
  await withFile((location) => {
    writeV1Journal(location);
    const journal = new SqliteDeliveryJournal(location);
    assert.equal(journal.enqueueSignalReconciliations(NOW), 0, "the requeued job covers them");
    journal.completeJob(journal.claimNextJob(NOW)!, NOW, { kind: "ignored", reason: "test" });
    journal.completeJob(journal.claimNextJob(NOW)!, NOW, { kind: "ignored", reason: "test" });
    assert.equal(journal.enqueueSignalReconciliations(NOW), 1);
    const job = journal.claimNextJob(NOW);
    assert.equal(job?.kind, "reconciliation");
    assert.equal(job?.reason, "identical_body");
    assert.equal(job?.subjectKey, SUBJECT);
    journal.close();
  });
});

test("opening a migrated journal again changes nothing", async () => {
  await withFile((location) => {
    writeV1Journal(location);
    new SqliteDeliveryJournal(location).close();
    const migrated = dump(location);
    assert.deepEqual(migrated.journal_meta?.map((row) => ({ ...(row as object) })), [{ key: "schema_version", value: "2" }]);
    assert.equal(migrated.jobs_v1, undefined);
    new SqliteDeliveryJournal(location).close();
    assert.deepEqual(dump(location), migrated);
  });
});

test("a migrated journal has the same schema as a new one", async () => {
  await withFile((location) => {
    const schema = (path: string) => {
      const db = new DatabaseSync(path);
      const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as
        { type: string; name: string; sql: string }[];
      db.close();
      return rows.map((row) => `${row.type} ${row.name}: ${row.sql.replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE").replace(/\s+/g, " ")}`);
    };
    writeV1Journal(location);
    new SqliteDeliveryJournal(location).close();
    new SqliteDeliveryJournal(`${location}.new`).close();
    assert.deepEqual(schema(location), schema(`${location}.new`));
  });
});

test("a migration that fails leaves the version 1 journal as it was", async () => {
  await withFile((location) => {
    writeV1Journal(location);
    // This name collides with one of the last tables the migration creates, so
    // the old jobs table has already been replaced when it fails.
    const raw = new DatabaseSync(location);
    raw.exec("CREATE TABLE analyses (blocker TEXT)");
    raw.close();
    const before = dump(location);

    assert.throws(() => new SqliteDeliveryJournal(location), /analyses already exists/);
    assert.deepEqual(dump(location), before);
    assert.equal(before.jobs?.length, V1_SEEDS.length);

    const repaired = new DatabaseSync(location);
    repaired.exec("DROP TABLE analyses");
    repaired.close();
    const journal = new SqliteDeliveryJournal(location);
    assert.equal(journal.get(keyOf(DELIVERY_D))?.jobState, "queued");
    assert.equal(journal.get(keyOf(DELIVERY_C))?.jobState, "failed");
    journal.close();
  });
});

test("processes that open one brand-new journal at the same moment all succeed", { timeout: 30_000 }, async () => {
  const children: ChildProcess[] = [];
  await withFile(async (location) => {
    try {
      for (let index = 0; index < 3; index += 1) {
        children.push(fork(new URL("./support/journal-opener.ts", import.meta.url)));
      }
      await Promise.all(children.map((child) => once(child, "message")));
      const problems: string[] = [];
      for (let round = 0; round < 25; round += 1) {
        const at = Date.now() + 5;
        const replies = children.map((child) => once(child, "message"));
        for (const child of children) child.send({ location: `${location}-${round}`, at });
        for (const [reply] of await Promise.all(replies) as [{ error: string | null }][]) {
          if (reply.error !== null) problems.push(`round ${round}: ${reply.error}`);
        }
      }
      assert.deepEqual(problems, []);
      const exits = children.map((child) => once(child, "exit"));
      for (const child of children) child.send(null as never);
      await Promise.all(exits);
    } finally {
      for (const child of children) child.kill();
    }
  });
});

test("switching a new file to WAL is retried while it is busy, until the timeout", async (t) => {
  await withFile((location) => {
    // SQLite reports this race at once and without waiting, so it is raised here on demand.
    const exec = DatabaseSync.prototype.exec;
    let tries = 0;
    let busyTries = 2;
    let errcode = 5;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      if (sql.includes("journal_mode") && tries++ < busyTries) {
        throw Object.assign(new Error("database is locked"), { errcode });
      }
      return exec.call(this, sql);
    });
    new SqliteDeliveryJournal(location).close();
    assert.equal(tries, 3);

    // An extended busy code counts as busy. The clock says the timeout has passed after two tries.
    [tries, busyTries, errcode] = [0, Number.POSITIVE_INFINITY, 261];
    const started = Date.now();
    let reads = 0;
    t.mock.method(Date, "now", () => started + (reads++ < 2 ? 0 : 60_000));
    assert.throws(() => new SqliteDeliveryJournal(location), /database is locked/);
    assert.equal(tries, 2);

    // Any other error is not retried.
    [tries, errcode] = [0, 10];
    assert.throws(() => new SqliteDeliveryJournal(location), /database is locked/);
    assert.equal(tries, 1);
  });
});
