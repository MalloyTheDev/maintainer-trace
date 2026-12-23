# MaintainerTrace

**An open, replayable evidence layer for maintainer attention.**

> Status: pre-alpha research scaffold. The local evidence engine and CLI work, a local GitHub webhook receiver verifies and journals deliveries, a GitHub pull-request reader passes recorded-response conformance, and a worker library connects the two against recorded responses. No GitHub App, live GitHub API access, hosted service, GitLab adapter, or Forgejo adapter has shipped yet.

MaintainerTrace turns repository facts into an auditable decision trace. It does not decide whether a contribution is "good," generate code, or replace a maintainer. It answers a narrower question:

> What deserves human attention next, and what exact evidence supports that routing decision?

Every surfaced finding must resolve to a source record. Missing coverage becomes `UNKNOWN`. Similarity is labeled as similarity, not probability. Priority is a repository policy result, not a universal risk or quality score.

## Why this exists

GitHub described the current asymmetry directly in 2026: creating contributions has become dramatically cheaper, while reviewing them still consumes human time. GitHub reported monthly merged pull requests growing from about 25 million in January 2023 to more than 90 million in 2026, and introduced persistent pull-request limits to help maintainers control volume.

Volume control is useful, but it does not tell a maintainer which item deserves attention or why. MaintainerTrace is intended to sit above forge APIs and CI systems, collect the available facts, preserve their provenance, and produce a compact review docket.

Read the [research landscape](docs/research/landscape-2026-09-02.md) for primary sources, competitors, naming collisions, and scope limits.

## The wedge

This is not an empty category. Google Oscar/Gaby, GitHub native features, PR-Agent, GitLab Duo, Rust Triagebot, Kubernetes Prow, Reviewpad, OpenSSF Minder, and commercial reviewers already address parts of maintainer toil.

MaintainerTrace focuses on a reusable layer those tools do not consistently make the product boundary:

- A forge-neutral claim and evidence contract.
- Replayable decisions bound to immutable repository revisions.
- First-class `UNKNOWN`, `PARTIAL`, `CONFLICTING`, and stale states.
- Separate values for evidence confidence, impact, similarity, coverage, and attention priority.
- Deterministic analyzers before optional model inference.
- A read-only default with a separate, policy-gated effects boundary for future mutations.

## Working vertical slice

The current CLI evaluates a normalized pull-request snapshot against a policy from the trusted base revision. It produces JSON, terminal text, or Markdown.

Implemented now:

- Content-addressed evidence records with SHA-256 integrity digests.
- Claims linked to supporting or contextual evidence.
- Changed-area and configured-owner routing.
- Required-check evaluation bound to the exact head SHA.
- Explicit API-surface signals and documentation policy checks.
- Deterministic title/path similarity for duplicate candidates.
- Policy-derived review priority with cited reasons.
- Trace replay identity and tamper verification.
- JSON Schema checks for committed fixtures, negative contract fixtures, and generated decision traces.
- Tests for stale checks, partial coverage, untrusted policy, replay, and tampering.
- A local GitHub webhook receiver that verifies `X-Hub-Signature-256` over the raw bytes before parsing, deduplicates deliveries, and journals each one with a queued job in SQLite.
- A GitHub pull-request reader that reports coverage and omissions for files, checks, and linked work, keeps each check's own head SHA, rechecks the revision, and keeps the raw responses. It is fixture-conformant: it passes the [provider conformance harness](docs/provider-conformance.md) over recorded, synthetic responses and has not been verified against live GitHub.
- A worker library that claims queued deliveries under a lease, reads each pull request and its base-revision policy again, stores the snapshot, policy, and trace, and reconciles out-of-order, twin, and missed updates. It is exercised against recorded responses only. See [ADR 0008](docs/adr/0008-worker-reads-the-provider.md) for its limits.

Not implemented yet:

- A live GitHub API transport, GitHub App authentication, or installation tokens ([issue #9](https://github.com/MalloyTheDev/maintainer-trace/issues/9)). Until it lands, the reader and worker run only against recorded responses, no command starts the worker, and no real webhook is analyzed.
- CODEOWNERS parsing.
- PostgreSQL storage, installation identity, or tenant isolation.
- Issue-template and reproducer analysis.
- GitLab or Forgejo conformance.
- Language-specific API compatibility analysis.
- Model inference, embeddings, or contributor-code execution.
- Provider comments, labels, checks, closing, merging, or other mutations.

## Quick start

Requirements: Node.js 24 or newer. The only runtime dependency is `@cfworker/json-schema`, which validates the published JSON Schemas. See [schema compatibility](docs/schema-compatibility.md).

```bash
git clone https://github.com/MalloyTheDev/maintainer-trace.git
cd maintainer-trace
npm install
npm test
npm run demo
```

Generate and verify a deterministic example trace:

```bash
node src/cli.ts evaluate examples/pr-4821.snapshot.json \
  --policy examples/policy.json \
  --evaluated-at 2026-09-02T00:00:00.000Z \
  --output trace.json

node src/cli.ts verify trace.json
```

Receive GitHub webhooks locally (the receiver verifies and journals deliveries; it does not analyze them):

```bash
export MAINTAINER_TRACE_WEBHOOK_SECRET='<the webhook secret configured in GitHub>'
node src/cli.ts serve-webhooks --journal deliveries.sqlite --port 8787
```

Point the GitHub webhook at `/webhooks/github` with content type `application/json`, behind TLS. During secret rotation, keep the old secret in `MAINTAINER_TRACE_WEBHOOK_SECRET_PREVIOUS` until GitHub sends with the new one. The journal file holds raw payloads, so treat it as private repository data. If you have a journal from an earlier version, stop its receiver before opening the file with this one: [migration is one way](docs/adr/0006-local-delivery-journal.md#migration-from-version-1).

Example terminal report:

```text
MAINTAINERTRACE DECISION TRACE
PR #4821  Priority: HIGH
Repository: example/renderer
Coverage: COMPLETE

Findings include:
  PASS     linux checks
  PASS     windows checks
  UNKNOWN  macos checks
  FAIL     Documentation
  WARN     Possible duplicate (0.87 similarity, not probability)
```

The example is synthetic and uses `.invalid` URLs. It proves engine behavior, not provider integration.

## Core invariants

1. Every surfaced claim references evidence, including claims that data is missing.
2. Every change-request report is bound to exact base and head revisions.
3. Incomplete inputs cannot produce a complete-looking report.
4. Confidence, impact, similarity, coverage, and priority remain separate.
5. Repository policy comes from the trusted base revision, never the contributor head.
6. Analyzers receive snapshots, not provider credentials.
7. Provider writes pass through a separate effects policy and are disabled by default.
8. Deterministic runs are replayable from stored inputs.
9. Later findings will supersede earlier findings rather than overwrite history.
10. MaintainerTrace consumes CI evidence; it is not a CI runner in the MVP.

## Target flow

Purpose: show how an authenticated forge event becomes a read-only, evidence-backed attention report.

```mermaid
flowchart TD
    A["Signed forge event"] --> B["Verify and journal"]
    B --> C["Immutable revision snapshot"]
    C --> D["Deterministic analyzers"]
    D --> E["Claims and evidence graph"]
    E --> F["Repository attention policy"]
    F --> G["Read-only report"]
```

Caption: Target MVP flow. For GitHub, the current scaffold implements verify-and-journal (B), a reader that builds a revision-bound snapshot from recorded responses (C), and the analyzer-to-report path (D to G). A worker library connects the journal to the reader, but nothing runs it on real deliveries because there is no live transport. Evidence basis: GitHub webhook guidance, GitLab webhook guidance, and the project architecture review captured in [architecture.md](docs/architecture.md).

## Repository map

```text
src/                    Evidence engine, domain types, CLI, renderers
src/ingress/            GitHub webhook signature verification, receiver, SQLite delivery journal
src/providers/          Provider reader interface, GitHub reads, conformance harness
src/worker/             Delivery worker and reconciliation (library only)
test/                   Node test-runner suites
test/support/           Shared helpers for cassettes and signed webhook deliveries
test/fixtures/github/   Recorded GitHub responses for provider conformance
test/fixtures/webhooks/ Synthetic GitHub webhook payloads
examples/               Synthetic snapshot and trusted policy
schemas/                Versioned interoperability contracts
docs/                   Architecture, evidence, security, research, ADRs, schema compatibility, provider conformance
.github/                Contribution templates and pinned CI workflows
scripts/                Formatting, schema, and test checks
```

## Design boundaries

- Do not detect or punish "AI authorship." Evaluate evidence quality and project fit.
- Do not auto-close a suspected duplicate.
- Do not call an uncalibrated retrieval score a probability.
- Do not interpret a green check from another SHA as passing.
- Do not claim an API change is breaking without a language-specific compatibility method.
- Do not execute contributor code in the service environment.
- Do not expose hidden model reasoning. Store concise rationale, evidence, method, and limitations.

## Documentation

- [Architecture](docs/architecture.md)
- [Evidence and claim model](docs/evidence-model.md)
- [Schema compatibility](docs/schema-compatibility.md)
- [Provider conformance](docs/provider-conformance.md)
- [Threat model](docs/threat-model.md)
- [Roadmap](ROADMAP.md)
- [Research landscape](docs/research/landscape-2026-09-02.md)
- [Architecture decisions](docs/adr/)
- [Contributing](CONTRIBUTING.md)
- [Governance](GOVERNANCE.md)
- [Security policy](SECURITY.md)

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
