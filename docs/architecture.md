# Architecture

Document status: target architecture plus a working vertical slice: an in-memory evidence engine, a local SQLite webhook journal, and a GitHub reader and delivery worker verified against recorded responses. Updated 2026-12-23.

## Architectural thesis

MaintainerTrace is an evidence engine with an attention-policy layer. It is not an AI code reviewer.

The first deployable system should be a modular monolith with asynchronous workers, PostgreSQL, and content-addressed blob storage. This keeps transactions, migrations, local development, and operational reasoning manageable while preserving package boundaries that can be split later if measurements justify it.

The current repository implements the provider-neutral domain, evidence ledger, deterministic rules, renderers, and replay verifier in memory. Committed fixtures and a generated decision trace are validated against the JSON Schemas during `npm run check`. A local GitHub webhook ingress verifies signatures, journals deliveries in SQLite, and queues delivery references for workers (see [ADR 0006](adr/0006-local-delivery-journal.md)). A GitHub pull-request reader and a provider conformance harness run against recorded responses; there is no live provider transport yet. A worker library claims queued deliveries, reads each pull request again through that reader, and stores the snapshot, policy, and trace (see [ADR 0008](adr/0008-worker-reads-the-provider.md) for its behavior and limits). No command runs it until the live transport exists. PostgreSQL persistence and effects remain design-only.

## System context

Purpose: identify the authoritative data source and the boundary of MaintainerTrace's decision authority.

```mermaid
flowchart LR
    F["Git forge"] -->|"events and API facts"| M["MaintainerTrace"]
    C["CI systems"] -->|"revision-bound results"| M
    P["Base-branch policy"] -->|"attention rules"| M
    M -->|"evidence docket"| H["Human maintainer"]
    H -->|"approval or correction"| M
```

Caption: MaintainerTrace routes attention using observed facts and repository policy. The human retains merge, close, reject, and exception authority. Evidence basis: project scope and GitHub's stated principle that maintainer tooling should support rather than replace decisions.

## Target runtime flow

1. Receive untouched webhook bytes.
2. Verify the provider signature before parsing.
3. Deduplicate by provider, installation, and delivery identifier.
4. Store the raw-body digest and durable delivery record.
5. Enqueue analysis transactionally and return success quickly.
6. Normalize the event while retaining a lossless provider payload reference.
7. Fetch an authoritative snapshot through a credential-owning provider reader.
8. Bind the snapshot to immutable subject revisions and record coverage.
9. Run deterministic analyzers over that snapshot.
10. Store evidence, claims, findings, and policy decisions append-only.
11. Render provider-independent reports.
12. If explicitly enabled, place a provider effect in a transactional outbox.
13. Recheck the subject revision immediately before publication.
14. Supersede stale runs and periodically reconcile missed events.

GitHub asks webhook receivers to respond with 2XX within ten seconds and recommends asynchronous processing. GitLab similarly recommends queueing work and handling duplicates. Those constraints drive the journal-and-worker boundary.

## Trust boundaries

Purpose: show where credentials and mutation authority are allowed.

```mermaid
flowchart LR
    subgraph T1["Untrusted inputs"]
        A["Events, diffs, comments, logs"]
    end
    subgraph T2["Credential boundary"]
        B["Ingress and provider reader"]
    end
    subgraph T3["Unprivileged analysis"]
        C["Immutable snapshot"] --> D["Analyzers and policy"]
    end
    subgraph T4["Mutation boundary"]
        E["Policy-gated effects worker"]
    end
    A --> B
    B --> C
    D -->|"effect plan"| E
```

Caption: Provider credentials remain in adapters and effects workers. Analyzers receive only bounded snapshots. Evidence basis: GitHub App least-permission guidance and the project threat model.

## Bounded contexts

| Context | Responsibility | MVP state |
|---|---|---|
| `ingress` | Signature verification, limits, deduplication, durable receipt | Local GitHub slice: HMAC verification, SQLite journal, transactional job queue with leases |
| `provider-github` | GitHub normalization, authenticated reads, report projection | Pull-request reader passes recorded conformance; base-policy and update-list reads tested against recorded responses; live reads planned |
| `domain` | Repository, subject, revision, check, claim, and evidence types | Scaffolded |
| `snapshot` | Immutable subject state and coverage | Input contract scaffolded; the worker stores each snapshot with its analysis |
| `analysis` | Analyzer orchestration and coverage propagation | In-memory engine, called by a worker library in `src/worker/` |
| `evidence` | Content hashes, provenance edges, export, verification | Scaffolded |
| `policy` | Deterministic attention and publication decisions | Scaffolded subset |
| `report` | JSON, terminal, Markdown, and later provider projections | Scaffolded |
| `effects` | Idempotent provider mutations behind explicit policy | Planned, disabled |
| `reconciliation` | Missed events and stale subject repair | Local pass for pull requests, in the worker library |
| `identity` | Installations, tenants, users, authorization | Planned |
| `telemetry` | Queue lag, failures, API budget, coverage, staleness | Planned |

## Domain separation

The system deliberately keeps these concepts distinct:

- `Evidence`: an observed or derived artifact with provenance and a digest.
- `Claim`: a predicate/value assertion, refutation, conflict, or unknown linked to evidence.
- `Finding`: one or more claims selected for a maintainer-facing report.
- `PolicyDecision`: a deterministic attention or publication result with matched reasons.
- `Effect`: a requested external mutation.
- `EffectReceipt`: the provider's response to a particular effect attempt.

A green check is evidence. "Required Linux tests passed on head SHA X" is a claim. "Linux checks PASS" is a finding. "HIGH priority" is a policy decision. Posting a check is an effect. None should be collapsed into a single model response.

## Policy trust root

Effective authority is the intersection of:

```text
service capability ceiling
AND actual provider grant
AND installation-owner settings
AND trusted base-branch repository policy
```

Deny wins. Repository policy can remove authority but cannot grant capabilities unavailable above it. A pull request changing MaintainerTrace policy is evaluated using the existing policy from its base revision. The proposed policy never evaluates itself.

## Data model and storage direction

The local journal stays on SQLite for one host. [ADR 0006](adr/0006-local-delivery-journal.md) lists what requires the move to PostgreSQL.

The deployable modular monolith is expected to use PostgreSQL for:

- tenants and installations;
- repositories and provider cursors;
- deliveries and canonical events;
- snapshots and content-addressed blob references;
- analysis and analyzer runs;
- evidence, claims, and evidence edges;
- policy evaluations and reports;
- effects, receipts, and human feedback.

Large raw payloads and artifacts should move to content-addressed blob storage. Operational tables remain relational. W3C PROV-JSON export may be added without storing RDF in the operational database.

Important uniqueness constraints will include delivery identity, analysis identity over revision/analyzer/policy digests, and idempotent provider effect identity.

## Provider contracts

Provider capability negotiation is preferred over pretending every forge behaves like GitHub. Adapters must retain provider extensions and return typed unknown/unsupported results rather than empty arrays.

Security classes remain separate:

- `WebhookAdapter`: raw-byte verification and normalization.
- `ProviderReader`: authenticated, read-only snapshot collection.
- `Analyzer`: snapshot-only computation with resource budgets.
- `ProviderPublisher`: narrow, policy-approved projections and effects.

GitHub is the first real adapter. GitLab and Forgejo remain experimental until conformance fixtures prove webhook authentication, event semantics, pagination, revision binding, and permission failure behavior.

The reader side of that rule is implemented. `ProviderAdapter` returns coverage and omissions per collection, a payload reference per item, and a revision check. The conformance harness replays recorded responses and computes a support level, and only a provider with a recorded live verification can be advertised. See [provider conformance](provider-conformance.md) and [ADR 0007](adr/0007-provider-conformance.md). In code, `ProviderAdapter` fills the `ProviderReader` role, and `GitHubWebhookIngress` with a `DeliveryJournal` fills the `WebhookAdapter` role for GitHub.

## Why not microservices yet

The early risks are semantic correctness, coverage honesty, provider drift, security boundaries, and usefulness to maintainers. Network partitions between many services would add failure modes before those boundaries stabilize. Package-level import constraints, separate worker processes, and separate credentials provide enough isolation for the initial system.

## Why not a vector database yet

Duplicate retrieval must first establish a labeled evaluation set and deterministic baselines. PostgreSQL full-text search plus `pg_trgm` is inspectable and operationally simple. Embedding reranking can be tested later and must report model, version, input scope, and calibration.

## References

- [GitHub webhook best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)
- [GitHub App best practices](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)
- [GitLab webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)
- [Forgejo webhooks](https://forgejo.org/docs/latest/user/repository/webhooks/)
- [W3C PROV-DM](https://www.w3.org/TR/prov-dm/)
- [in-toto Attestation Framework](https://github.com/in-toto/attestation/blob/main/spec/README.md)
