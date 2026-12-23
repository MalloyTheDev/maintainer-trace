import { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../src/canonical.ts";
import { deliveryKey } from "../../src/ingress/journal.ts";
import { DELIVERY_A, DELIVERY_B, DELIVERY_C, DELIVERY_D, fixtureBytes } from "./webhooks.ts";

/** The version 1 schema exactly as it shipped. Never update it to match newer code. */
const V1_SCHEMA = `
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

export const REPLAY_DELIVERY = "b5d7f9a1-cc78-11e3-81ab-4c9367dc0958";

const RECEIVED = {
  A: "2026-12-01T10:00:01.000Z",
  B: "2026-12-01T10:05:01.000Z",
  C: "2026-12-01T10:06:01.000Z",
  D: "2026-12-01T10:07:01.000Z",
};

interface V1Seed {
  deliveryId: string;
  fixture: string;
  event: string;
  action: string | null;
  subjectKey: string | null;
  subjectUpdatedAt: string | null;
  ordering: string;
  receivedAt: string;
  jobId: number;
  jobState: string;
  jobAttempts: number;
}

const SUBJECT = "9001:pull_request:42";

/** One delivery per job state. The late one is out of order; the first one also has a replay. */
export const V1_SEEDS: readonly V1Seed[] = [
  {
    deliveryId: DELIVERY_A, fixture: "pull-request-opened.json", event: "pull_request", action: "opened",
    subjectKey: SUBJECT, subjectUpdatedAt: "2026-12-01T10:00:00Z", ordering: "in_order", receivedAt: RECEIVED.A,
    jobId: 3, jobState: "done", jobAttempts: 1,
  },
  {
    deliveryId: DELIVERY_B, fixture: "pull-request-synchronize.json", event: "pull_request", action: "synchronize",
    subjectKey: SUBJECT, subjectUpdatedAt: "2026-12-01T10:05:00Z", ordering: "in_order", receivedAt: RECEIVED.B,
    jobId: 5, jobState: "claimed", jobAttempts: 2,
  },
  {
    deliveryId: DELIVERY_C, fixture: "pull-request-labeled-late.json", event: "pull_request", action: "labeled",
    subjectKey: SUBJECT, subjectUpdatedAt: "2026-12-01T10:02:00Z", ordering: "out_of_order", receivedAt: RECEIVED.C,
    jobId: 6, jobState: "failed", jobAttempts: 4,
  },
  {
    deliveryId: DELIVERY_D, fixture: "push.json", event: "push", action: null,
    subjectKey: null, subjectUpdatedAt: null, ordering: "unordered", receivedAt: RECEIVED.D,
    jobId: 9, jobState: "queued", jobAttempts: 0,
  },
];

export const keyOf = (deliveryId: string): string => deliveryKey("77", "9001", deliveryId);

/** Writes a version 1 journal file the way the version 1 receiver would have left it. */
export function writeV1Journal(location: string): void {
  const db = new DatabaseSync(location);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(V1_SCHEMA);
    db.exec("INSERT INTO journal_meta (key, value) VALUES ('schema_version', '1')");
    for (const seed of V1_SEEDS) {
      const body = fixtureBytes(seed.fixture);
      const digest = sha256(body);
      const key = keyOf(seed.deliveryId);
      db.prepare("INSERT INTO payloads (digest, body, bytes) VALUES (?, ?, ?)").run(digest, body, body.byteLength);
      db.prepare(`INSERT INTO deliveries VALUES (?, 'github', '77', '9001', ?, ?, ?, 'current', ?, ?, ?, ?, ?, ?, ?, 1)`)
        .run(
          key, seed.deliveryId, seed.event, seed.action, digest, body.byteLength,
          seed.subjectKey, seed.subjectUpdatedAt, seed.ordering, seed.receivedAt, seed.receivedAt,
        );
      db.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?)")
        .run(seed.jobId, key, seed.jobState, seed.jobAttempts, seed.receivedAt, seed.receivedAt);
    }
    db.prepare("INSERT INTO subject_watermarks VALUES (?, ?, ?)")
      .run(SUBJECT, "2026-12-01T10:05:00Z", keyOf(DELIVERY_B));
    db.prepare(`INSERT INTO delivery_replays (original_delivery_key, delivery_id, key_id, received_at)
      VALUES (?, ?, 'current', ?)`).run(keyOf(DELIVERY_A), REPLAY_DELIVERY, "2026-12-01T10:08:01.000Z");
  } finally {
    db.close();
  }
}
