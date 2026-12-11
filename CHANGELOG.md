# Changelog

All notable changes will be documented here. The project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and intends to use Semantic Versioning after its public contracts stabilize.

## [Unreleased]

### Added

- GitHub webhook ingress: `X-Hub-Signature-256` verification over untouched bytes with constant-time comparison and secret rotation, delivery-ID and replayed-body deduplication per installation and repository, explicit out-of-order marking, and a durable SQLite delivery journal with a transactional job queue (`maintainer-trace serve-webhooks`). No new dependency; it uses `node:sqlite`.
- JSON Schema 2020-12 checks for committed snapshot and policy fixtures, generated decision traces, and negative contract fixtures.
- Dependency-free Node.js 24 evidence engine and CLI.
- Content-addressed evidence, claims, findings, policy decisions, and trace verification.
- Deterministic area, required-check, API/docs, and duplicate-candidate analyzers.
- Synthetic pull-request and base-policy fixtures.
- Initial architecture, threat model, research landscape, schemas, ADRs, governance, and CI.

### Fixed

- Evaluation rejects coverage states outside complete, partial, and unknown instead of treating them as complete.
- Evaluation rejects timestamps that do not include a timezone offset.

[Unreleased]: https://github.com/MalloyTheDev/maintainer-trace
