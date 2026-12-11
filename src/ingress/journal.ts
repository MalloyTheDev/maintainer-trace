import { DatabaseSync } from "node:sqlite";

export type DeliveryOrdering = "in_order" | "out_of_order" | "unordered";

export type JobState = "queued" | "claimed" | "done" | "failed";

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

export interface ClaimedJob {
  jobId: number;
  attempts: number;
  delivery: DeliveryReference;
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
  claimNextJob(now: string): ClaimedJob | undefined;
  completeJob(jobId: number, now: string): void;
  failJob(jobId: number, now: string, options: { retry: boolean }): void;
  replays(deliveryKey: string): { deliveryId: string; receivedAt: string }[];
  close(): void;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS journal_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS payloads (
  digest TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  bytes INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS deliveries (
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

CREATE TABLE IF NOT EXISTS delivery_replays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  original_delivery_key TEXT NOT NULL REFERENCES deliveries(delivery_key),
  delivery_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  received_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS subject_watermarks (
  subject_key TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  delivery_key TEXT NOT NULL REFERENCES deliveries(delivery_key)
) STRICT;

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_key TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_key),
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  enqueued_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (state, id);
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

/**
 * A durable delivery journal and work queue on the SQLite engine built into
 * Node.js. Every acceptance writes the raw body, the delivery record, the
 * subject watermark, and the queued job in one immediate transaction, so a
 * crash never leaves a journaled delivery without its job or a job without its
 * delivery. Uniqueness constraints, not application checks alone, prevent a
 * second job for the same delivery.
 *
 * Pass ":memory:" for tests. Any other value is a file path.
 */
export class SqliteDeliveryJournal implements DeliveryJournal {
  readonly #db: DatabaseSync;

  constructor(location: string) {
    this.#db = new DatabaseSync(location);
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    if (location !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL;");
      this.#db.exec("PRAGMA synchronous = FULL;");
    }
    this.#db.exec(SCHEMA);
    const version = this.#db
      .prepare("SELECT value FROM journal_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (version === undefined) {
      this.#db
        .prepare("INSERT INTO journal_meta (key, value) VALUES ('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
    } else if (version.value !== String(SCHEMA_VERSION)) {
      this.#db.close();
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
    const { record, body } = delivery;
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
          .prepare(`INSERT INTO jobs (delivery_key, state, attempts, enqueued_at, updated_at)
            VALUES (?, 'queued', 0, ?, ?)`)
          .run(key, record.receivedAt, record.receivedAt);
        jobId = Number(result.lastInsertRowid);
      }

      return { kind: "accepted", deliveryKey: key, ordering, jobId };
    });
  }

  get(key: string): StoredDelivery | undefined {
    const row = this.#db
      .prepare(`SELECT deliveries.*, jobs.state AS job_state
        FROM deliveries LEFT JOIN jobs ON jobs.delivery_key = deliveries.delivery_key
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

  claimNextJob(now: string): ClaimedJob | undefined {
    return this.#transaction(() => {
      const row = this.#db
        .prepare(`SELECT jobs.id AS job_id, jobs.attempts AS job_attempts, deliveries.*
          FROM jobs JOIN deliveries ON deliveries.delivery_key = jobs.delivery_key
          WHERE jobs.state = 'queued'
          ORDER BY jobs.id
          LIMIT 1`)
        .get() as (DeliveryRow & { job_id: number; job_attempts: number }) | undefined;
      if (row === undefined) return undefined;
      this.#db
        .prepare(`UPDATE jobs SET state = 'claimed', attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND state = 'queued'`)
        .run(now, row.job_id);
      return {
        jobId: row.job_id,
        attempts: row.job_attempts + 1,
        delivery: {
          deliveryKey: row.delivery_key,
          provider: "github",
          installationId: row.installation_id,
          repositoryId: row.repository_id,
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          bodyDigest: row.body_digest,
          ordering: row.ordering as DeliveryOrdering,
        },
      };
    });
  }

  #transitionClaimed(jobId: number, state: JobState, now: string): void {
    const result = this.#db
      .prepare("UPDATE jobs SET state = ?, updated_at = ? WHERE id = ? AND state = 'claimed'")
      .run(state, now, jobId);
    if (Number(result.changes) !== 1) {
      throw new Error(`Job ${jobId} is not claimed`);
    }
  }

  completeJob(jobId: number, now: string): void {
    this.#transitionClaimed(jobId, "done", now);
  }

  failJob(jobId: number, now: string, options: { retry: boolean }): void {
    this.#transitionClaimed(jobId, options.retry ? "queued" : "failed", now);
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
