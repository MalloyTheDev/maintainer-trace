# Changelog

All notable changes will be documented here. The project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and intends to use Semantic Versioning after its public contracts stabilize.

## [Unreleased]

### Added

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
