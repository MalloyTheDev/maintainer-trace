# ADR 0006: Journal webhook deliveries in the SQLite engine built into Node.js

- Status: accepted
- Date: 2026-12-11
- Amended: 2026-12-23

## Context

Issue #2 asks for the first secure ingress slice: verify GitHub's signature over untouched bytes, deduplicate deliveries, store delivery metadata and a raw-body digest durably, enqueue work transactionally, and answer GitHub within its ten-second window.

The target architecture uses PostgreSQL. No database layer exists yet, and the threat model asks for minimal dependencies. A PostgreSQL client, a migration tool, and a running database server would all arrive before the project can show that the ingress invariants hold.

Node.js 24 ships `node:sqlite`, a synchronous SQLite binding with transactions, uniqueness constraints, and file durability. It adds no package to the dependency graph.

## Decision

Journal deliveries through a `DeliveryJournal` interface. The first implementation, `SqliteDeliveryJournal`, uses `node:sqlite`.

- One `BEGIN IMMEDIATE` transaction stores the raw body (content-addressed by SHA-256), the delivery record, the subject watermark, and the queued job. A failure rolls all of them back and the receiver answers 503.
- Uniqueness is enforced by the database: one delivery per provider, installation, repository, and delivery id; one body digest per installation and repository; one job per delivery. GitHub documents only the delivery id as the replay defense, so a genuine byte-identical twin is possible. It is recorded as a replay with no job of its own, and the reconciliation pass handles it (see [ADR 0008](0008-worker-reads-the-provider.md)).
- File journals use WAL mode with `synchronous = FULL`, so an acknowledged delivery survives a crash.
- A `journal_meta` schema version is checked on open. Version 1 is migrated to version 2 in one transaction. Any other unknown version is refused.
- Workers claim jobs under a lease. A claimed job carries a `DeliveryReference` (identifiers, event, and body digest). Workers read the stored bytes by digest. No provider credential is stored in or returned by the journal.

## Consequences

- The ingress invariants are executable and tested today, including restart durability.
- `node:sqlite` is experimental in Node.js 24.0 to 24.14 and prints an `ExperimentalWarning`. It is a release candidate from 24.15.0 and not yet stable, so its API could still change. The CLI loads it only for `serve-webhooks`, so `evaluate` and `verify` are unaffected, and the `DeliveryJournal` interface keeps any API change local.
- SQLite serializes writers. That is enough for a receiver and its workers on one host. It is not a multi-node deployment story.
- PostgreSQL remains the deployable target. A PostgreSQL journal must pass the same ingress tests, with the same uniqueness constraints and the same single-transaction acceptance, and the same worker tests.
- Raw payloads live in the journal file, and so do analyses once a worker has run. Operators must treat that file as private repository data: restrict its permissions, include it in retention and deletion policy, and never ship it in bug reports.

## Amendment, 2026-12-23: keep SQLite for one host, require PostgreSQL beyond it

The journal now also holds leases, reconciliation jobs, and analyses, so a worker process shares the file with the receiver. That raised the question of moving to PostgreSQL first.

### Decision

SQLite stays for local, single-host use. A PostgreSQL journal is required before more than one host shares a queue, and before anything is hosted. It implements `DeliveryJournal` and must pass the same journal and worker tests.

Reasons:

- SQLite allows [one writer at a time](https://www.sqlite.org/wal.html). Journal transactions make no network calls, so the receiver and a few workers on one host can take turns. A writer waits up to five seconds for the lock. After that the receiver answers 503, or the worker stops with the error.
- WAL mode needs every process that uses the file to be on the same host, and it does [not work over a network filesystem](https://www.sqlite.org/wal.html). A shared volume is not a way to add a second host.
- `node:sqlite` is a release candidate since Node.js 24.15, not a stable API. That is acceptable for a local tool behind an interface.
- A database server would add a dependency and an operating burden without changing any behavior the tests check on one host.

Move to PostgreSQL when any of these is true:

- a receiver or worker has to run on a second host;
- the service is hosted for anyone other than the operator who runs it;
- the only storage available is a network filesystem;
- lock waits cause 503 responses or stop workers.

### Migration from version 1

Opening a version 1 file with this version migrates it to version 2 in one transaction. Deliveries, payloads, and jobs are kept. A job marked claimed goes back to the queue, because no version 1 worker shipped.

Migration is one way. Stop the running version 1 receiver before opening the file with the new version. A version 1 receiver left running cannot queue jobs in the migrated file and answers 503, and version 1 refuses to open the file again. Copy the file after stopping the receiver if you may need to go back.
