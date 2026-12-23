# Roadmap

MaintainerTrace is pre-alpha. Milestones are capability gates, not date promises.

## M0: Contract-first scaffold

Status: in progress.

- [x] Project scope and explicit non-goals.
- [x] Initial evidence, claim, finding, and policy types.
- [x] Replayable decision digest and verification CLI.
- [x] Synthetic pull-request fixture and deterministic rules.
- [x] Initial threat model, research register, and ADRs.
- [x] Validate committed JSON Schemas against every fixture in CI.
- [ ] Add a formal claim taxonomy and compatibility policy.
- [ ] Establish benchmark-data governance and privacy rules.

Exit gate: a third party can implement a compatible producer from the schemas without reading engine internals.

## M1: GitHub audit spine

Status: in progress.

- [ ] GitHub App with minimum read permissions.
- [x] Raw-byte HMAC verification before JSON parsing.
- [x] Durable webhook journal and delivery-ID deduplication (local SQLite journal, [ADR 0006](docs/adr/0006-local-delivery-journal.md)).
- [x] Fast acknowledgement with a transactional work queue.
- [x] Asynchronous workers that process queued deliveries (library with recorded responses, [ADR 0008](docs/adr/0008-worker-reads-the-provider.md)).
- [x] Reconciliation for missed or out-of-order deliveries (same library, pull requests only).
- [ ] Live GitHub transport, and a command that runs the worker with it.
- [ ] Immutable snapshots bound to base and head SHA. Snapshots are bound and stored, and a trace carries its snapshot's digest, but a snapshot stored without a trace has no digest.
- [ ] PostgreSQL schema and content-addressed blob storage. Required before a second host or any hosting ([ADR 0006](docs/adr/0006-local-delivery-journal.md)).

Exit gate: identical authenticated inputs and policy reproduce the same decision identity after a clean rebuild.

## M2: Deterministic pull-request intelligence

Status: in progress.

- [x] Complete changed-file collection with truncation detection (fixture-conformant against recorded GitHub responses; live transport arrives with the GitHub App).
- [ ] Base-branch CODEOWNERS parser and conformance tests.
- [x] Provider check/status ingestion with revision binding (recorded responses; live transport arrives with the GitHub App).
- [x] Explicit linked-work discovery (same-repository references; cross-repository references are reported, not fetched).
- [x] Documentation-change check for API-surface changes against configured documentation paths.
- [ ] Broader documentation policy rules.
- [ ] Supported-language API-surface analyzers.
- [x] JSON, terminal, and Markdown projections.
- [ ] GitHub Check projection.

Exit gate: no partial provider response can be presented as complete, and no check from the wrong SHA can pass.

## M3: Maintainer-facing review docket

- Evidence drill-down UI.
- Supersession and stale-run history.
- Repository attention-policy editor with dry-run traces.
- Human correction capture.
- Transactional effect outbox.
- Optional GitHub Check publication, with comments and labels still disabled.

Exit gate: every UI conclusion can be traced to policy, analyzer version, immutable snapshot, and source artifact.

## M4: Issue intelligence

- Template-field completeness.
- Reproduction specification status.
- Reported-version validation against known releases.
- PostgreSQL full-text and trigram candidate retrieval.
- Maintainer-labeled duplicate evaluation set.
- Safe contributor-facing suggestions requiring human approval.

Exit gate: candidate precision, abstention, override rate, and time-to-triage are reported on a held-out set.

## M5: Reliability and self-hosting

- Installation lifecycle and tenant-isolation tests.
- API-budget controller, backpressure, and cost limits.
- Private-data retention, export, and deletion controls.
- Self-hosted Docker Compose deployment.
- Signed releases, SBOM, provenance, and restore testing.

Exit gate: fault-injection tests cover ingress, queueing, analysis, and effect publication boundaries.

## M6: Optional model assistance

- Model-produced candidates enter as `basis: model`, never direct facts.
- Bounded, redacted context with no provider credentials or tools.
- Local and self-hosted model routes.
- Public evaluation harness and calibration reports.
- Model/provider/version captured in every derived claim.

Exit gate: models beat deterministic baselines on a representative holdout without increasing harmful false positives beyond a maintainer-approved budget.

## Later provider work

GitLab and Forgejo follow a provider conformance harness after the GitHub audit spine is stable. Their adapter interfaces may land earlier, but support will not be advertised until webhook security, pagination, event ordering, permission failure, and provider-version fixtures pass. The reader conformance harness exists ([provider conformance](docs/provider-conformance.md)); webhook and event-ordering conformance for other forges does not yet.

## Explicitly deferred

- Kubernetes or a microservice decomposition.
- A dedicated vector database before PostgreSQL retrieval is measured.
- Arbitrary in-process npm plugins.
- Autonomous closing, rejecting, merging, or code changes.
- General execution of contributor-provided code.
- Contributor reputation scores or AI-authorship detection.
