# Changelog

All notable changes will be documented here. The project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and intends to use Semantic Versioning after its public contracts stabilize.

## [Unreleased]

### Added

- Delivery worker library: claims jobs under a lease, reads the pull request and its base-revision policy (`.maintainer-trace.json`) again for every job, retries failures that can pass, and stores the snapshot, policy, and trace. A reconciliation pass queues fresh reads for out-of-order deliveries, byte-identical twins, and missed updates. It runs against recorded responses only and has no CLI command ([ADR 0008](docs/adr/0008-worker-reads-the-provider.md)).
- GitHub webhook ingress: `X-Hub-Signature-256` verification over untouched bytes with constant-time comparison and secret rotation, delivery-ID and replayed-body deduplication per installation and repository, explicit out-of-order marking, and a durable SQLite delivery journal with a transactional job queue (`maintainer-trace serve-webhooks`). No new dependency; it uses `node:sqlite`.
- GitHub pull-request reader with per-collection coverage and omissions, stale-check preservation, revision recheck, and lossless payload references, plus a provider conformance harness that runs recorded responses and only advertises providers with a live verification record, so GitHub is reported as fixture-conformant, not supported.
- JSON Schema 2020-12 checks for committed snapshot and policy fixtures, generated decision traces, and negative contract fixtures.
- Node.js 24 evidence engine and CLI whose only runtime dependency is `@cfworker/json-schema`, used for schema validation.
- Content-addressed evidence, claims, findings, policy decisions, and trace verification.
- Deterministic area, required-check, API/docs, and duplicate-candidate analyzers.
- Synthetic pull-request and base-policy fixtures.
- Initial architecture, threat model, research landscape, schemas, ADRs, governance, and CI.

### Changed

- The delivery journal schema is now version 2. Opening a version 1 file migrates it, one way. Stop the version 1 receiver first ([ADR 0006](docs/adr/0006-local-delivery-journal.md#migration-from-version-1)).

### Fixed

- A check record with a state outside the contract counts as unknown and is no longer hidden by a passing record of the same name.
- Evaluation rejects a snapshot without a `relatedChanges` list instead of failing with an internal type error.
- Evaluation rejects coverage states outside complete, partial, and unknown instead of treating them as complete.
- Evaluation rejects timestamps that do not include a timezone offset.
- A required check with several current-head records of the same name and platform is decided by the worst of them, so a passing record can no longer hide a failing or unfinished one.

[Unreleased]: https://github.com/MalloyTheDev/maintainer-trace
