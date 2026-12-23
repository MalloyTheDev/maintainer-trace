import { DatabaseSync } from "node:sqlite";
import type { ChangeSnapshot, DecisionTrace, MaintainerPolicy } from "../model.ts";

export type DeliveryOrdering = "in_order" | "out_of_order" | "unordered";

export type JobState = "queued" | "claimed" | "done" | "failed";

/** Why a subject is read again without a delivery job of its own. */
export type ReconciliationReason = "out_of_order" | "identical_body" | "missed_update" | "incomplete_read";

/** How long a claim lasts before another worker may take the job. */
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/** Delivery metadata that is safe to store, log, and hand to a worker. */
export interface DeliveryRecord {
  deliveryKey: string;
  provider: "github";
  installationId: string;
  repositoryId: string;
  deliveryId: string;
  event: string;
  action: string | null;
  keyId: string;
  bodyDigest: string;
  bodyBytes: number;
  subjectKey: string | null;
  subjectUpdatedAt: string | null;
  ordering: DeliveryOrdering;
  receivedAt: string;
}

/** What a worker receives. It names a stored delivery; it never carries a credential. */
export interface DeliveryReference {
  deliveryKey: string;
  provider: "github";
  installationId: string;
  repositoryId: string;
  deliveryId: string;
  event: string;
  action: string | null;
  bodyDigest: string;
  ordering: DeliveryOrdering;
}

/**
 * Identifies one attempt at one job. `attempts` is the fencing token: it grows
 * with every claim, so a worker whose lease ran out cannot finish a job that
 * another worker has claimed since.
 */
export interface JobClaim {
  jobId: number;
  attempts: number;
}

export interface ClaimedJob extends JobClaim {
  kind: "delivery" | "reconciliation";
  /** Set for reconciliation jobs only. */
  reason: ReconciliationReason | null;
  /** What the job is about. A missed update names its repository's latest delivery, not its own. */
  subjectKey: string | null;
  claimedAt: string;
  leaseExpiresAt: string;
  delivery: DeliveryReference;
}

/** Raised when a worker reports on a job it no longer holds. */
export class LeaseLostError extends Error {
  constructor(jobId: number) {
    super(`Job ${jobId} is not claimed by this attempt`);
    this.name = "LeaseLostError";
  }
}

export interface JobStatus {
  jobId: number;
  kind: ClaimedJob["kind"];
  reason: ReconciliationReason | null;
  state: JobState;
  attempts: number;
  subjectKey: string | null;
  availableAt: string;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
  /** A fixed reason code from the last failure, expiry, or skip. Never payload text. */
  lastReason: string | null;
}

export type AnalysisOutcome = "evaluated" | "policy_not_found" | "policy_invalid";

/** One read of a subject and, when a trusted policy was found, its decision trace. */
export interface NewAnalysis {
  outcome: AnalysisOutcome;
  /** When the read started, by this machine's clock. */
  observedAt: string;
  /**
   * The provider's `updated_at` for the state that was read, or null when the
   * read was not good enough to count as current.
   */
  subjectUpdatedAt: string | null;
  snapshot: ChangeSnapshot;
  policy: MaintainerPolicy | null;
  trace: DecisionTrace | null;
  /** Why the policy could not be used. Names schema paths, never file content. */
  policyProblem: string | null;
}

export interface StoredAnalysis extends NewAnalysis {
  analysisId: number;
  jobId: number;
  installationId: string;
  repositoryId: string;
  subjectKey: string;
}

export type JobResult =
  | { kind: "analyzed"; analysis: NewAnalysis }
  | { kind: "ignored"; reason: string };

export interface StaleSubject {
  installationId: string;
  repositoryId: string;
  subjectKey: string;
  /** Any stored delivery of the repository; it tells the worker the repository's name. */
  deliveryKey: string;
  providerUpdatedAt: string;
}

export interface StoredDelivery extends DeliveryRecord {
  attempts: number;
  lastReceivedAt: string;
  jobState: JobState | null;
}

export interface NewDelivery {
  record: Omit<DeliveryRecord, "deliveryKey" | "ordering">;
  body: Uint8Array;
  enqueue: boolean;
}

export type JournalOutcome =
  | { kind: "accepted"; deliveryKey: string; ordering: DeliveryOrdering; jobId: number | null }
  | { kind: "redelivered"; deliveryKey: string; attempts: number }
  | { kind: "replayed_body"; deliveryKey: string; originalDeliveryKey: string }
  | { kind: "conflict"; deliveryKey: string };

export interface DeliveryJournal {
  record(delivery: NewDelivery): JournalOutcome;
  get(deliveryKey: string): StoredDelivery | undefined;
  payload(bodyDigest: string): Uint8Array | undefined;
  claimNextJob(now: string, options?: { leaseMs?: number }): ClaimedJob | undefined;
  /**
   * Returns expired claims to the queue, or fails them once `maxAttempts` is
   * used up. A job whose previous attempt failed for another reason is then
   * exhausted, so one crash does not lose it. Two expiries in a row are final,
   * because the job itself may be what stops its workers.
   */
  releaseExpiredClaims(now: string, options: { maxAttempts: number }): { requeued: number; failed: number };
  /**
   * Finishes a job and stores its analysis in the same transaction. When a
   * delivery's read does not count as current (`subjectUpdatedAt` is null), it
   * also queues one `incomplete_read` job, unless the pull request has another
   * open job.
   */
  completeJob(claim: JobClaim, now: string, result: JobResult): void;
  /**
   * Requeues the job for `retryAt`, or fails it when `retryAt` is null. A job
   * that failed only because it ran out of attempts is `exhausted`, and
   * `reviveExhaustedJobs` can bring it back.
   */
  failJob(claim: JobClaim, now: string, options: { reason: string; retryAt: string | null; exhausted?: boolean }): void;
  job(jobId: number): JobStatus | undefined;
  /**
   * Gives one more attempt to the newest exhausted job of each pull request per
   * installation. Skips it if the pull request has an open job, or if a read
   * that started at or after the job's queue time counts as current. An outage
   * that outlasts every retry therefore delays an update but does not lose it.
   */
  reviveExhaustedJobs(now: string): number;
  /**
   * Queues one job for each pull request that has an out-of-order delivery or a
   * byte-identical twin newer than its latest analysis.
   */
  enqueueSignalReconciliations(now: string): number;
  /** Queues a job when the provider reports a newer update than the latest analysis read. */
  enqueueStaleSubject(subject: StaleSubject, now: string): boolean;
  /** The most recent delivery of every repository that has sent one. */
  latestDeliveries(): DeliveryReference[];
  /** Newest observation first. The first entry is the current analysis. */
  analyses(installationId: string, subjectKey: string): StoredAnalysis[];
  replays(deliveryKey: string): { deliveryId: string; receivedAt: string }[];
  close(): void;
}

const SCHEMA_VERSION = 2;

/** How long opening a journal keeps trying while another process creates it. */
const OPEN_TIMEOUT_MS = 5000;

const META_SCHEMA = `
CREATE TABLE IF NOT EXISTS journal_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

const DELIVERY_SCHEMA = `
CREATE TABLE payloads (
  digest TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  bytes INTEGER NOT NULL
) STRICT;

CREATE TABLE deliveries (
  delivery_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  event TEXT NOT NULL,
  action TEXT,
  key_id TEXT NOT NULL,
  body_digest TEXT NOT NULL REFERENCES payloads(digest),
  body_bytes INTEGER NOT NULL,
  subject_key TEXT,
  subject_updated_at TEXT,
  ordering TEXT NOT NULL CHECK (ordering IN ('in_order', 'out_of_order', 'unordered')),
  first_received_at TEXT NOT NULL,
  last_received_at TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 1),
  UNIQUE (provider, installation_id, repository_id, delivery_id),
  UNIQUE (provider, installation_id, repository_id, body_digest)
) STRICT;

CREATE TABLE delivery_replays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  original_delivery_key TEXT NOT NULL REFERENCES deliveries(delivery_key),
  delivery_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  received_at TEXT NOT NULL
) STRICT;

CREATE TABLE subject_watermarks (
  subject_key TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  delivery_key TEXT NOT NULL REFERENCES deliveries(delivery_key)
) STRICT;
`;

const JOBS_TABLE = `
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('delivery', 'reconciliation')),
  reason TEXT CHECK (reason IN ('out_of_order', 'identical_body', 'missed_update', 'incomplete_read')),
  dedupe_key TEXT NOT NULL UNIQUE,
  delivery_key TEXT NOT NULL REFERENCES deliveries(delivery_key),
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  subject_key TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  enqueued_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  claimed_at TEXT,
  lease_expires_at TEXT,
  last_reason TEXT,
  exhausted INTEGER NOT NULL DEFAULT 0 CHECK (exhausted IN (0, 1)),
  CHECK (exhausted = 0 OR state = 'failed'),
  CHECK ((kind = 'reconciliation') = (reason IS NOT NULL)),
  CHECK (kind = 'delivery' OR subject_key IS NOT NULL),
  CHECK ((state = 'claimed') = (claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL))
) STRICT;
`;

const WORK_SCHEMA = `
CREATE INDEX jobs_by_state ON jobs (state, available_at, id);
CREATE INDEX jobs_by_subject ON jobs (installation_id, subject_key, state);
CREATE INDEX jobs_exhausted ON jobs (installation_id, subject_key) WHERE exhausted = 1;
CREATE UNIQUE INDEX one_job_per_delivery ON jobs (delivery_key) WHERE kind = 'delivery';
CREATE INDEX deliveries_out_of_order ON deliveries (first_received_at) WHERE ordering = 'out_of_order';

CREATE TABLE analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id),
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('evaluated', 'policy_not_found', 'policy_invalid')),
  observed_at TEXT NOT NULL,
  subject_updated_at TEXT,
  snapshot TEXT NOT NULL,
  policy TEXT,
  trace TEXT,
  policy_problem TEXT,
  CHECK ((outcome = 'evaluated') = (policy IS NOT NULL AND trace IS NOT NULL))
) STRICT;

CREATE INDEX analyses_by_subject ON analyses (installation_id, subject_key, observed_at);
`;

/**
 * Version 1 had no leases, reconciliation jobs, or analyses. Its claimed jobs
 * go back to the queue: no version 1 worker shipped, so none is running.
 */
const MIGRATE_1_TO_2 = `
DROP INDEX jobs_by_state;
ALTER TABLE jobs RENAME TO jobs_v1;
${JOBS_TABLE}
INSERT INTO jobs (
  id, kind, dedupe_key, delivery_key, installation_id, repository_id, subject_key,
  state, attempts, enqueued_at, updated_at, available_at
)
SELECT
  jobs_v1.id, 'delivery', 'delivery:' || jobs_v1.delivery_key, jobs_v1.delivery_key,
  deliveries.installation_id, deliveries.repository_id, deliveries.subject_key,
  CASE jobs_v1.state WHEN 'claimed' THEN 'queued' ELSE jobs_v1.state END,
  jobs_v1.attempts, jobs_v1.enqueued_at, jobs_v1.updated_at, jobs_v1.enqueued_at
FROM jobs_v1 JOIN deliveries ON deliveries.delivery_key = jobs_v1.delivery_key;
DROP TABLE jobs_v1;
${WORK_SCHEMA}
`;

export function deliveryKey(
  installationId: string,
  repositoryId: string,
  deliveryId: string,
): string {
  return `github:${installationId}:${repositoryId}:${deliveryId}`;
}

interface DeliveryRow {
  delivery_key: string;
  provider: string;
  installation_id: string;
  repository_id: string;
  delivery_id: string;
  event: string;
  action: string | null;
  key_id: string;
  body_digest: string;
  body_bytes: number;
  subject_key: string | null;
  subject_updated_at: string | null;
  ordering: string;
  first_received_at: string;
  last_received_at: string;
  attempts: number;
  job_state: string | null;
}

function toStored(row: DeliveryRow): StoredDelivery {
  return {
    deliveryKey: row.delivery_key,
    provider: "github",
    installationId: row.installation_id,
    repositoryId: row.repository_id,
    deliveryId: row.delivery_id,
    event: row.event,
    action: row.action,
    keyId: row.key_id,
    bodyDigest: row.body_digest,
    bodyBytes: row.body_bytes,
    subjectKey: row.subject_key,
    subjectUpdatedAt: row.subject_updated_at,
    ordering: row.ordering as DeliveryOrdering,
    receivedAt: row.first_received_at,
    lastReceivedAt: row.last_received_at,
    attempts: row.attempts,
    jobState: row.job_state as JobState | null,
  };
}

interface JobRow {
  id: number;
  kind: string;
  reason: string | null;
  state: string;
  attempts: number;
  subject_key: string | null;
  available_at: string;
  claimed_at: string | null;
  lease_expires_at: string | null;
  last_reason: string | null;
}

interface AnalysisRow {
  id: number;
  job_id: number;
  installation_id: string;
  repository_id: string;
  subject_key: string;
  outcome: string;
  observed_at: string;
  subject_updated_at: string | null;
  snapshot: string;
  policy: string | null;
  trace: string | null;
  policy_problem: string | null;
}

interface SignalRow {
  installation_id: string;
  repository_id: string;
  subject_key: string;
  delivery_key: string;
  reason: string;
  marker: string;
}

function toReference(row: DeliveryRow): DeliveryReference {
  return {
    deliveryKey: row.delivery_key,
    provider: "github",
    installationId: row.installation_id,
    repositoryId: row.repository_id,
    deliveryId: row.delivery_id,
    event: row.event,
    action: row.action,
    bodyDigest: row.body_digest,
    ordering: row.ordering as DeliveryOrdering,
  };
}

/** Stored times are compared as text, so they must all share one format. */
function instant(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("Journal times must be valid timestamps");
  return new Date(parsed).toISOString();
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  // The low byte is the primary result code; 5 is SQLITE_BUSY.
  return typeof code === "number" && (code & 0xff) === 5;
}

/**
 * A durable delivery journal and work queue on the SQLite engine built into
 * Node.js. Every acceptance writes the raw body, the delivery record, the
 * subject watermark, and the queued job in one immediate transaction, so a
 * crash never leaves a journaled delivery without its job or a job without its
 * delivery. Uniqueness constraints, not application checks alone, prevent a
 * second job for the same delivery.
 *
 * Workers hold a job through a lease. A job and its analysis are finished in
 * one transaction that also checks the claim, so a crash or a lost lease never
 * leaves half a result.
 *
 * Pass ":memory:" for tests. Any other value is a file path.
 */
export class SqliteDeliveryJournal implements DeliveryJournal {
  readonly #db: DatabaseSync;

  constructor(location: string) {
    this.#db = new DatabaseSync(location);
    try {
      this.#db.exec("PRAGMA foreign_keys = ON;");
      this.#db.exec(`PRAGMA busy_timeout = ${OPEN_TIMEOUT_MS};`);
      if (location !== ":memory:") {
        this.#enableWal();
        this.#db.exec("PRAGMA synchronous = FULL;");
      }
      this.#transaction(() => this.#prepareSchema());
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /**
   * SQLite reports a busy database at once, without the busy timeout, when two
   * processes switch a new file to WAL together. The receiver and a worker can
   * both start on a new file, so the switch is retried here.
   */
  #enableWal(): void {
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    for (;;) {
      try {
        this.#db.exec("PRAGMA journal_mode = WAL;");
        return;
      } catch (error) {
        if (!isBusy(error) || Date.now() >= deadline) throw error;
        sleepSync(20);
      }
    }
  }

  #prepareSchema(): void {
    this.#db.exec(META_SCHEMA);
    const version = this.#db
      .prepare("SELECT value FROM journal_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (version === undefined) {
      this.#db.exec(DELIVERY_SCHEMA);
      this.#db.exec(JOBS_TABLE);
      this.#db.exec(WORK_SCHEMA);
      this.#db
        .prepare("INSERT INTO journal_meta (key, value) VALUES ('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
    } else if (version.value === "1") {
      this.#db.exec(MIGRATE_1_TO_2);
      this.#db
        .prepare("UPDATE journal_meta SET value = ? WHERE key = 'schema_version'")
        .run(String(SCHEMA_VERSION));
    } else if (version.value !== String(SCHEMA_VERSION)) {
      throw new Error(`Unsupported delivery journal schema version: ${version.value}`);
    }
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  record(delivery: NewDelivery): JournalOutcome {
    const { body } = delivery;
    const record = { ...delivery.record, receivedAt: instant(delivery.record.receivedAt) };
    const key = deliveryKey(record.installationId, record.repositoryId, record.deliveryId);

    return this.#transaction((): JournalOutcome => {
      const existing = this.#db
        .prepare("SELECT body_digest FROM deliveries WHERE delivery_key = ?")
        .get(key) as { body_digest: string } | undefined;
      if (existing) {
        if (existing.body_digest !== record.bodyDigest) {
          return { kind: "conflict", deliveryKey: key };
        }
        this.#db
          .prepare(`UPDATE deliveries
            SET attempts = attempts + 1, last_received_at = ?
            WHERE delivery_key = ?`)
          .run(record.receivedAt, key);
        const updated = this.#db
          .prepare("SELECT attempts FROM deliveries WHERE delivery_key = ?")
          .get(key) as { attempts: number };
        return { kind: "redelivered", deliveryKey: key, attempts: updated.attempts };
      }

      const sameBody = this.#db
        .prepare(`SELECT delivery_key FROM deliveries
          WHERE provider = 'github' AND installation_id = ? AND repository_id = ? AND body_digest = ?`)
        .get(record.installationId, record.repositoryId, record.bodyDigest) as
        | { delivery_key: string }
        | undefined;
      if (sameBody) {
        this.#db
          .prepare(`INSERT INTO delivery_replays (original_delivery_key, delivery_id, key_id, received_at)
            VALUES (?, ?, ?, ?)`)
          .run(sameBody.delivery_key, record.deliveryId, record.keyId, record.receivedAt);
        return {
          kind: "replayed_body",
          deliveryKey: key,
          originalDeliveryKey: sameBody.delivery_key,
        };
      }

      let ordering: DeliveryOrdering = "unordered";
      if (record.subjectKey !== null && record.subjectUpdatedAt !== null) {
        const watermark = this.#db
          .prepare("SELECT updated_at FROM subject_watermarks WHERE subject_key = ?")
          .get(record.subjectKey) as { updated_at: string } | undefined;
        const incoming = Date.parse(record.subjectUpdatedAt);
        ordering = watermark !== undefined && incoming < Date.parse(watermark.updated_at)
          ? "out_of_order"
          : "in_order";
      }

      this.#db
        .prepare("INSERT OR IGNORE INTO payloads (digest, body, bytes) VALUES (?, ?, ?)")
        .run(record.bodyDigest, body, body.byteLength);
      this.#db
        .prepare(`INSERT INTO deliveries (
            delivery_key, provider, installation_id, repository_id, delivery_id, event, action,
            key_id, body_digest, body_bytes, subject_key, subject_updated_at, ordering,
            first_received_at, last_received_at, attempts
          ) VALUES (?, 'github', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
        .run(
          key,
          record.installationId,
          record.repositoryId,
          record.deliveryId,
          record.event,
          record.action,
          record.keyId,
          record.bodyDigest,
          record.bodyBytes,
          record.subjectKey,
          record.subjectUpdatedAt,
          ordering,
          record.receivedAt,
          record.receivedAt,
        );

      if (ordering === "in_order") {
        this.#db
          .prepare(`INSERT INTO subject_watermarks (subject_key, updated_at, delivery_key)
            VALUES (?, ?, ?)
            ON CONFLICT (subject_key) DO UPDATE SET
              updated_at = excluded.updated_at,
              delivery_key = excluded.delivery_key`)
          .run(record.subjectKey, record.subjectUpdatedAt, key);
      }

      let jobId: number | null = null;
      if (delivery.enqueue) {
        const result = this.#db
          .prepare(`INSERT INTO jobs (
              kind, dedupe_key, delivery_key, installation_id, repository_id, subject_key,
              state, enqueued_at, updated_at, available_at
            ) VALUES ('delivery', ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
          .run(
            `delivery:${key}`,
            key,
            record.installationId,
            record.repositoryId,
            record.subjectKey,
            record.receivedAt,
            record.receivedAt,
            record.receivedAt,
          );
        jobId = Number(result.lastInsertRowid);
      }

      return { kind: "accepted", deliveryKey: key, ordering, jobId };
    });
  }

  get(key: string): StoredDelivery | undefined {
    const row = this.#db
      .prepare(`SELECT deliveries.*, jobs.state AS job_state
        FROM deliveries LEFT JOIN jobs
          ON jobs.delivery_key = deliveries.delivery_key AND jobs.kind = 'delivery'
        WHERE deliveries.delivery_key = ?`)
      .get(key) as DeliveryRow | undefined;
    return row === undefined ? undefined : toStored(row);
  }

  payload(bodyDigest: string): Uint8Array | undefined {
    const row = this.#db
      .prepare("SELECT body FROM payloads WHERE digest = ?")
      .get(bodyDigest) as { body: Uint8Array } | undefined;
    return row === undefined ? undefined : new Uint8Array(row.body);
  }

  claimNextJob(now: string, options: { leaseMs?: number } = {}): ClaimedJob | undefined {
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("leaseMs must be a positive integer");
    const claimedAt = instant(now);
    const leaseExpiresAt = new Date(Date.parse(claimedAt) + leaseMs).toISOString();
    return this.#transaction(() => {
      const row = this.#db
        .prepare(`SELECT jobs.id AS job_id, jobs.attempts AS job_attempts, jobs.kind AS job_kind,
            jobs.reason AS job_reason, jobs.subject_key AS job_subject_key, deliveries.*
          FROM jobs JOIN deliveries ON deliveries.delivery_key = jobs.delivery_key
          WHERE jobs.state = 'queued' AND jobs.available_at <= ?
          ORDER BY jobs.id
          LIMIT 1`)
        .get(claimedAt) as
        | (DeliveryRow & {
          job_id: number;
          job_attempts: number;
          job_kind: string;
          job_reason: string | null;
          job_subject_key: string | null;
        })
        | undefined;
      if (row === undefined) return undefined;
      this.#db
        .prepare(`UPDATE jobs
          SET state = 'claimed', attempts = attempts + 1, updated_at = ?, claimed_at = ?, lease_expires_at = ?
          WHERE id = ?`)
        .run(claimedAt, claimedAt, leaseExpiresAt, row.job_id);
      return {
        jobId: row.job_id,
        attempts: row.job_attempts + 1,
        kind: row.job_kind as ClaimedJob["kind"],
        reason: row.job_reason as ReconciliationReason | null,
        subjectKey: row.job_subject_key,
        claimedAt,
        leaseExpiresAt,
        delivery: toReference(row),
      };
    });
  }

  releaseExpiredClaims(now: string, options: { maxAttempts: number }): { requeued: number; failed: number } {
    const at = instant(now);
    return this.#transaction(() => {
      const failed = this.#db
        .prepare(`UPDATE jobs
          SET state = 'failed', updated_at = ?, claimed_at = NULL, lease_expires_at = NULL,
            exhausted = (last_reason IS NOT NULL AND last_reason <> 'lease_expired'), last_reason = 'lease_expired'
          WHERE state = 'claimed' AND lease_expires_at <= ? AND attempts >= ?`)
        .run(at, at, options.maxAttempts);
      const requeued = this.#db
        .prepare(`UPDATE jobs
          SET state = 'queued', updated_at = ?, available_at = ?, claimed_at = NULL, lease_expires_at = NULL,
            last_reason = 'lease_expired'
          WHERE state = 'claimed' AND lease_expires_at <= ?`)
        .run(at, at, at);
      return { requeued: Number(requeued.changes), failed: Number(failed.changes) };
    });
  }

  #finishClaim(claim: JobClaim, now: string, state: JobState, reason: string | null, availableAt: string): void {
    const result = this.#db
      .prepare(`UPDATE jobs
        SET state = ?, updated_at = ?, available_at = ?, claimed_at = NULL, lease_expires_at = NULL, last_reason = ?
        WHERE id = ? AND state = 'claimed' AND attempts = ?`)
      .run(state, now, availableAt, reason, claim.jobId, claim.attempts);
    if (Number(result.changes) !== 1) throw new LeaseLostError(claim.jobId);
  }

  completeJob(claim: JobClaim, now: string, result: JobResult): void {
    const at = instant(now);
    this.#transaction(() => {
      this.#finishClaim(claim, at, "done", result.kind === "ignored" ? result.reason : null, at);
      if (result.kind === "ignored") return;
      const { analysis } = result;
      const stored = this.#db
        .prepare(`INSERT INTO analyses (
            job_id, installation_id, repository_id, subject_key, outcome, observed_at,
            subject_updated_at, snapshot, policy, trace, policy_problem
          )
          SELECT id, installation_id, repository_id, subject_key, ?, ?, ?, ?, ?, ?, ?
          FROM jobs WHERE id = ? AND subject_key IS NOT NULL`)
        .run(
          analysis.outcome,
          instant(analysis.observedAt),
          analysis.subjectUpdatedAt === null ? null : instant(analysis.subjectUpdatedAt),
          JSON.stringify(analysis.snapshot),
          analysis.policy === null ? null : JSON.stringify(analysis.policy),
          analysis.trace === null ? null : JSON.stringify(analysis.trace),
          analysis.policyProblem,
          claim.jobId,
        );
      if (Number(stored.changes) !== 1) throw new Error(`Job ${claim.jobId} has no subject to analyze`);
      if (analysis.subjectUpdatedAt !== null) return;
      const incomplete = this.#db
        .prepare(`SELECT installation_id, repository_id, subject_key, delivery_key FROM jobs
          WHERE id = ? AND kind = 'delivery' AND NOT EXISTS (
            SELECT 1 FROM jobs AS open_job
            WHERE open_job.installation_id = jobs.installation_id
              AND open_job.subject_key = jobs.subject_key
              AND open_job.state IN ('queued', 'claimed')
          )`)
        .get(claim.jobId) as Omit<SignalRow, "reason" | "marker"> | undefined;
      if (incomplete !== undefined) {
        this.#enqueueReconciliation(incomplete, "incomplete_read", incomplete.delivery_key, at);
      }
    });
  }

  failJob(
    claim: JobClaim,
    now: string,
    options: { reason: string; retryAt: string | null; exhausted?: boolean },
  ): void {
    const at = instant(now);
    const retryAt = options.retryAt === null ? null : instant(options.retryAt);
    this.#transaction(() => {
      this.#finishClaim(claim, at, retryAt === null ? "failed" : "queued", options.reason, retryAt ?? at);
      if (retryAt === null && options.exhausted) {
        this.#db.prepare("UPDATE jobs SET exhausted = 1 WHERE id = ?").run(claim.jobId);
      }
    });
  }

  job(jobId: number): JobStatus | undefined {
    const row = this.#db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
    if (row === undefined) return undefined;
    return {
      jobId: row.id,
      kind: row.kind as JobStatus["kind"],
      reason: row.reason as ReconciliationReason | null,
      state: row.state as JobState,
      attempts: row.attempts,
      subjectKey: row.subject_key,
      availableAt: row.available_at,
      claimedAt: row.claimed_at,
      leaseExpiresAt: row.lease_expires_at,
      lastReason: row.last_reason,
    };
  }

  /** Inserts a reconciliation job unless one with the same cause was ever queued. */
  #enqueueReconciliation(
    subject: Pick<SignalRow, "installation_id" | "repository_id" | "subject_key" | "delivery_key">,
    reason: ReconciliationReason,
    marker: string,
    now: string,
  ): boolean {
    const result = this.#db
      .prepare(`INSERT INTO jobs (
          kind, reason, dedupe_key, delivery_key, installation_id, repository_id, subject_key,
          state, enqueued_at, updated_at, available_at
        ) VALUES ('reconciliation', ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
        ON CONFLICT (dedupe_key) DO NOTHING`)
      .run(
        reason,
        `${reason}:${subject.installation_id}:${subject.subject_key}:${marker}`,
        subject.delivery_key,
        subject.installation_id,
        subject.repository_id,
        subject.subject_key,
        now,
        now,
        now,
      );
    return Number(result.changes) === 1;
  }

  reviveExhaustedJobs(now: string): number {
    const at = instant(now);
    // The attempt count is kept, because it is the fencing token. It is already
    // at the limit, so a revived job that fails again is exhausted at once.
    const result = this.#db
      .prepare(`UPDATE jobs
        SET state = 'queued', exhausted = 0, updated_at = ?, available_at = ?
        WHERE id IN (
          SELECT MAX(lost.id) FROM jobs AS lost
          WHERE lost.exhausted = 1
            AND NOT EXISTS (
              SELECT 1 FROM analyses
              WHERE analyses.installation_id = lost.installation_id
                AND analyses.subject_key = lost.subject_key
                AND analyses.observed_at >= lost.enqueued_at
                AND analyses.subject_updated_at IS NOT NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs AS open_job
              WHERE open_job.installation_id = lost.installation_id
                AND open_job.subject_key = lost.subject_key
                AND open_job.state IN ('queued', 'claimed')
            )
          GROUP BY lost.installation_id, lost.subject_key
        )`)
      .run(at, at);
    return Number(result.changes);
  }

  enqueueSignalReconciliations(now: string): number {
    const at = instant(now);
    return this.#transaction(() => {
      // A signal is settled once the subject was read after it arrived, and it
      // waits while any job for the subject is still open. Several signals for
      // one subject need only one read, so the newest stands for all of them.
      // That also bounds what a replayed capture can cost: one read per pass.
      const rows = this.#db
        .prepare(`WITH signals AS (
            SELECT installation_id, repository_id, subject_key, delivery_key,
              'out_of_order' AS reason, delivery_key AS marker, first_received_at AS received_at
            FROM deliveries WHERE ordering = 'out_of_order'
            UNION ALL
            SELECT deliveries.installation_id, deliveries.repository_id, deliveries.subject_key,
              deliveries.delivery_key, 'identical_body', CAST(delivery_replays.id AS TEXT),
              delivery_replays.received_at
            FROM delivery_replays
            JOIN deliveries ON deliveries.delivery_key = delivery_replays.original_delivery_key
          )
          SELECT * FROM signals
          WHERE subject_key LIKE '%:pull_request:%'
            AND NOT EXISTS (
              SELECT 1 FROM analyses
              WHERE analyses.installation_id = signals.installation_id
                AND analyses.subject_key = signals.subject_key
                AND analyses.observed_at >= signals.received_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs
              WHERE jobs.installation_id = signals.installation_id
                AND jobs.subject_key = signals.subject_key
                AND jobs.state IN ('queued', 'claimed')
            )
          ORDER BY received_at, marker`)
        .all() as unknown as SignalRow[];
      const newest = new Map(rows.map((row) => [`${row.installation_id}:${row.subject_key}`, row]));
      let enqueued = 0;
      for (const row of newest.values()) {
        if (this.#enqueueReconciliation(row, row.reason as ReconciliationReason, row.marker, at)) enqueued += 1;
      }
      return enqueued;
    });
  }

  enqueueStaleSubject(subject: StaleSubject, now: string): boolean {
    const at = instant(now);
    const updatedAt = instant(subject.providerUpdatedAt);
    return this.#transaction(() => {
      const open = this.#db
        .prepare(`SELECT 1 FROM jobs
          WHERE installation_id = ? AND subject_key = ? AND state IN ('queued', 'claimed') LIMIT 1`)
        .get(subject.installationId, subject.subjectKey);
      if (open !== undefined) return false;
      const current = this.#db
        .prepare(`SELECT subject_updated_at FROM analyses
          WHERE installation_id = ? AND subject_key = ?
          ORDER BY observed_at DESC, id DESC LIMIT 1`)
        .get(subject.installationId, subject.subjectKey) as { subject_updated_at: string | null } | undefined;
      if (current?.subject_updated_at != null && current.subject_updated_at >= updatedAt) return false;
      return this.#enqueueReconciliation(
        {
          installation_id: subject.installationId,
          repository_id: subject.repositoryId,
          subject_key: subject.subjectKey,
          delivery_key: subject.deliveryKey,
        },
        "missed_update",
        updatedAt,
        at,
      );
    });
  }

  latestDeliveries(): DeliveryReference[] {
    const rows = this.#db
      .prepare(`SELECT * FROM deliveries
        WHERE rowid IN (
          SELECT MAX(rowid) FROM deliveries
          WHERE repository_id <> 'none'
          GROUP BY installation_id, repository_id
        )
        ORDER BY rowid`)
      .all() as unknown as DeliveryRow[];
    return rows.map(toReference);
  }

  analyses(installationId: string, subjectKey: string): StoredAnalysis[] {
    const rows = this.#db
      .prepare(`SELECT * FROM analyses
        WHERE installation_id = ? AND subject_key = ?
        ORDER BY observed_at DESC, id DESC`)
      .all(installationId, subjectKey) as unknown as AnalysisRow[];
    return rows.map((row) => ({
      analysisId: row.id,
      jobId: row.job_id,
      installationId: row.installation_id,
      repositoryId: row.repository_id,
      subjectKey: row.subject_key,
      outcome: row.outcome as AnalysisOutcome,
      observedAt: row.observed_at,
      subjectUpdatedAt: row.subject_updated_at,
      snapshot: JSON.parse(row.snapshot) as ChangeSnapshot,
      policy: row.policy === null ? null : JSON.parse(row.policy) as MaintainerPolicy,
      trace: row.trace === null ? null : JSON.parse(row.trace) as DecisionTrace,
      policyProblem: row.policy_problem,
    }));
  }

  replays(key: string): { deliveryId: string; receivedAt: string }[] {
    const rows = this.#db
      .prepare(`SELECT delivery_id, received_at FROM delivery_replays
        WHERE original_delivery_key = ? ORDER BY id`)
      .all(key) as { delivery_id: string; received_at: string }[];
    return rows.map((row) => ({ deliveryId: row.delivery_id, receivedAt: row.received_at }));
  }

  close(): void {
    this.#db.close();
  }
}
