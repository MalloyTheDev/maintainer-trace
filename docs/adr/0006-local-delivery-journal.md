# ADR 0006: Journal webhook deliveries in the SQLite engine built into Node.js

- Status: accepted
- Date: 2026-12-11

## Context

Issue #2 asks for the first secure ingress slice: verify GitHub's signature over untouched bytes, deduplicate deliveries, store delivery metadata and a raw-body digest durably, enqueue work transactionally, and answer GitHub within its ten-second window.

The target architecture uses PostgreSQL. No database layer exists yet, and the threat model asks for minimal dependencies. A PostgreSQL client, a migration tool, and a running database server would all arrive before the project can show that the ingress invariants hold.

Node.js 24 ships `node:sqlite`, a synchronous SQLite binding with transactions, uniqueness constraints, and file durability. It adds no package to the dependency graph.

## Decision

Journal deliveries through a `DeliveryJournal` interface. The first implementation, `SqliteDeliveryJournal`, uses `node:sqlite`.

- One `BEGIN IMMEDIATE` transaction stores the raw body (content-addressed by SHA-256), the delivery record, the subject watermark, and the queued job. A failure rolls all of them back and the receiver answers 503.
- Uniqueness is enforced by the database: one delivery per provider, installation, repository, and delivery id; one body digest per installation and repository; one job per delivery. Body-digest deduplication assumes two distinct deliveries never carry byte-identical bodies. GitHub documents only the delivery id as the replay defense, so a genuine byte-identical twin is recorded as a replay with no job until reconciliation exists.
- File journals use WAL mode with `synchronous = FULL`, so an acknowledged delivery survives a crash.
- A `journal_meta` schema version is checked on open. An unknown version is refused, not migrated silently.
- Workers claim jobs that carry a `DeliveryReference` (identifiers, event, and body digest). They read the stored bytes by digest. No provider credential is stored in or returned by the journal.

## Consequences

- The ingress invariants are executable and tested today, including restart durability.
- `node:sqlite` is experimental in Node.js 24.0 to 24.14 and prints an `ExperimentalWarning`. It is a release candidate from 24.15.0 and not yet stable, so its API could still change. The CLI loads it only for `serve-webhooks`, so `evaluate` and `verify` are unaffected, and the `DeliveryJournal` interface keeps any API change local.
- SQLite serializes writers. That is enough for a single receiver process. It is not a multi-node deployment story.
- PostgreSQL remains the deployable target. A PostgreSQL journal must pass the same ingress tests, with the same uniqueness constraints and the same single-transaction acceptance.
- Raw payloads live in the journal file. Operators must treat that file as private repository data: restrict its permissions, include it in retention and deletion policy, and never ship it in bug reports.
