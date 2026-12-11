# Threat model

Document status: initial design threat model, 2026-09-02, updated 2026-12-11 with the implemented GitHub webhook ingress controls and the provider reader's coverage and revision controls (recorded responses only). It does not certify a deployed system because no deployed service exists.

## Assets

- Provider installation credentials and webhook secrets.
- Private repository source, issue content, and metadata.
- Evidence authenticity, integrity, tenant boundaries, and retention state.
- Maintainer attention and community trust.
- Provider API budgets and compute budgets.
- Policy authority and effect approvals.

## Adversaries and failure sources

- A malicious external contributor.
- A compromised contributor or bot account.
- Poisoned issue, documentation, or retrieval corpora.
- A malicious or compromised analyzer/model/provider.
- Cross-tenant access bugs.
- Operator error, provider drift, event loss, and out-of-order delivery.
- Supply-chain compromise of Actions, packages, images, or build infrastructure.

## Untrusted content

Issue bodies, comments, diffs, branch names, commit messages, repository files, test logs, linked pages, and retrieved history are all attacker-controlled content. They can contain prompt injection, terminal control characters, misleading links, secrets, decompression bombs, or resource-exhaustion payloads.

No content instruction grants authority. Models receive bounded content with no provider credentials, shell, network, or effect tools.

## Primary threats and controls

| Threat | Initial control |
|---|---|
| Forged webhook | Verify HMAC over untouched raw bytes using constant-time comparison before parsing |
| Replay/duplicate delivery | Unique provider delivery key and idempotent state transitions |
| Missed/out-of-order event | Durable journal, reconciliation, revision checks, supersession |
| Stale report after force-push | Bind to base/head SHA and recheck before projection |
| Partial provider data looks complete | Coverage on every snapshot and claim; omissions propagate; the provider reader marks short, failed, or unreadable lists partial or unknown |
| Green check from wrong revision | Store check head SHA; mismatches become stale/unknown; the reader rechecks head and base after collection |
| PR changes its own policy | Load policy only from the trusted base revision |
| Prompt injection triggers mutation | Tool-less model boundary and deterministic effects policy |
| Analyzer steals provider token | Snapshots only; tokens remain in provider brokers |
| Arbitrary plugin compromise | No in-process third-party plugins; later use process/WASI isolation |
| Contributor code compromises service | No execution in MVP |
| Private data leaks to a model | Opt-in routing, redaction, tenant policy, bounded context, no default external model |
| Cross-tenant retrieval leak | Tenant-scoped keys, queries, caches, and conformance tests |
| Self-hosted forge SSRF | Explicit host allowlists, DNS/IP validation, metadata-address denial |
| Bot feedback loop | Effect fingerprints, self-event suppression, idempotent update-in-place projection |
| Cost exhaustion | Per-installation budgets, bounded payloads, backpressure, time/memory limits |
| Publicly harmful classification | Candidate language, cited rationale, human control, no reputation or AI-authorship score |
| Supply-chain compromise | Immutable action/image pins, minimal dependencies, SBOM, signed provenance |

## Implemented ingress controls

These controls exist in `src/ingress/` and are exercised by the named tests. A row is only listed here when a test fails if the control is removed.

| Control | Implementation | Tests |
|---|---|---|
| HMAC-SHA256 over untouched bytes, compared in constant time, before parsing | `verifyGitHubSignature` in [signature.ts](../src/ingress/signature.ts) | [webhook-signature.test.ts](../test/webhook-signature.test.ts): "a signature over the untouched bytes verifies", "re-encoding the JSON ... invalidates the signature", "changing one byte of the body invalidates the signature"; [webhook-ingress.test.ts](../test/webhook-ingress.test.ts): "a signed body that is not a JSON object is rejected after verification" |
| Missing, malformed, and forged signatures rejected with no journal write | `GitHubWebhookIngress.receive` in [github-webhook.ts](../src/ingress/github-webhook.ts) | webhook-ingress.test.ts: "forged, missing, and malformed signatures are rejected and nothing is journaled"; webhook-signature.test.ts: "malformed signature headers are rejected before any comparison" |
| Secret rotation without dropped deliveries | Multiple active secrets, matched secret id recorded per delivery | webhook-signature.test.ts: "during rotation the previous secret still verifies; after rotation it does not"; webhook-ingress.test.ts: "a delivery signed with the previous secret is accepted during rotation" |
| Delivery-ID deduplication within an installation and repository | `UNIQUE (provider, installation_id, repository_id, delivery_id)` and one job per delivery in [journal.ts](../src/ingress/journal.ts) | webhook-ingress.test.ts: "a redelivery of the same delivery id produces no second job", "the same delivery id in another installation is a separate delivery", "a known delivery id with different bytes is a conflict" |
| Captured-request replay under a new delivery id | `UNIQUE (provider, installation_id, repository_id, body_digest)`; replays recorded, no job | webhook-ingress.test.ts: "a captured body replayed under a new delivery id produces no second job" |
| Durable journal and transactional enqueue | One `BEGIN IMMEDIATE` transaction for body, record, watermark, and job; WAL with full sync; 503 on failure | webhook-ingress.test.ts: "the journal survives a restart and still deduplicates", "a journal failure returns 503", "a failure inside the journal transaction rolls back every write of that delivery", "a journal written by an unknown schema version is refused" |
| Out-of-order deliveries made explicit | Per-subject `updated_at` watermark; `in_order`, `out_of_order`, or `unordered` on every delivery and job | webhook-ingress.test.ts: "an older subject update arriving late is marked out of order", "the subject watermark does not move backwards", "events without a timestamped subject are explicitly unordered" |
| Fast acknowledgement | No network calls or analysis in the request path; 10-second request and header timeouts | [webhook-server.test.ts](../test/webhook-server.test.ts): "a signed delivery over HTTP is acknowledged with 2XX well inside ten seconds", "the server bounds how long a request may take" |
| Bounded payloads | 25 MB default limit, checked on declared length and while streaming | webhook-server.test.ts: "an oversized declared body is refused without reading it", "an oversized streamed body is cut off at the limit" |
| No secrets or payload content in logs | Fixed log fields only; parser and storage error messages are never logged | webhook-ingress.test.ts: "logs carry identifiers and outcomes, never secrets or payload content"; webhook-signature.test.ts: "secret validation errors never include the secret value" |
| Workers get a delivery reference, not a credential | `claimNextJob` returns a `DeliveryReference` | webhook-ingress.test.ts: "the worker receives a delivery reference and never a credential" |
| Secrets kept out of process arguments | `serve-webhooks` reads secrets from the environment and refuses `--secret` | webhook-server.test.ts: "webhook secrets are refused as arguments and read from the environment" |

## Effects boundary

The observation deployment requests read permissions only. Future publication uses a separate narrow credential and transactional outbox. Closing, rejecting, merging, changing code, and modifying labels remain disabled until each effect has:

- an explicit installation-owner opt-in;
- a base-branch repository policy rule;
- an idempotency key;
- a fresh subject-revision precondition;
- an audit receipt;
- a tested rollback or correction path.

## Future reproducer execution

Reproducer validation is not present. If introduced, it requires disposable VM or microVM isolation with:

- no provider or build secrets;
- no network by default;
- read-only source plus a disposable output volume;
- CPU, memory, process, disk, and wall-time quotas;
- pinned toolchain images;
- attested logs and destruction after the run.

A syntactically complete reproduction, a resolvable artifact, and an actually reproduced behavior are distinct states.

## Residual risks

- SHA-256 trace integrity does not establish source authenticity without authenticated receipts or signatures.
- GitHub's webhook signature covers the body only. It has no timestamp and does not cover the delivery id header, so a captured request stays valid forever. Body-digest deduplication stops a replay from creating new work, but the receiver must still be served only over TLS.
- Body-digest deduplication assumes two distinct deliveries never carry byte-identical bodies. GitHub documents only the delivery id as the replay defense, so a genuine byte-identical twin would be recorded as a replay with no job until reconciliation exists.
- The local delivery journal stores raw payloads, which can include private repository data. Its file permissions and retention are an operator responsibility until retention controls ship.
- Heuristic retrieval can still bias maintainers even when labeled correctly.
- A human may over-trust a polished report despite limitations.
- Provider APIs can omit or reinterpret fields across versions. Recorded conformance cassettes can drift from live behavior, which is why support also requires a live verification record.
- A pagination `Link` header is attacker-influenced if a proxy or provider is compromised. The reader never requests its URL and reads only the page number.
- Base-branch policy may itself be malicious or misconfigured.
- No architecture completely removes moderation and community harm.

## Security references

- [GitHub webhook validation](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [GitHub webhook best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)
- [GitHub App best practices](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)
- [GitHub secure use reference](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitLab signed webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)
- [Forgejo Actions security](https://forgejo.org/docs/v15.0/user/actions/security/)
- [OWASP LLM01: Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- [NIST AI 600-1](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf)
