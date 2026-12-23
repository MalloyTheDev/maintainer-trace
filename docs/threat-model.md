# Threat model

Document status: initial design threat model, 2026-09-02, updated 2026-12-23 with the implemented GitHub webhook ingress controls, the provider reader's coverage and revision controls, and the delivery worker's controls (reader and worker against recorded responses only). It does not certify a deployed system because no deployed service exists.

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

## Implemented ingress and worker controls

These controls exist in `src/ingress/`, `src/providers/`, and `src/worker/` and are exercised by the named tests. A row is only listed here when a test fails if the control is removed.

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
| Old or replayed payloads cannot become the current analysis | The payload supplies only the repository name, and the current analysis is the newest read in [github-worker.ts](../src/worker/github-worker.ts) | [github-worker.test.ts](../test/github-worker.test.ts): "a signed delivery becomes a stored, verifiable trace bound to the provider's revisions", "an out-of-order delivery is read again and the current analysis has the provider's newest head", "when two reads finish in the opposite order they started, the newer observation is current" |
| Stored payload and repository identity checked before use | Body digest rechecked before the name is read; repository id compared after the read | github-worker.test.ts: "a stored payload that was changed or removed is not trusted for the repository name", "a repository whose name now belongs to another repository is not analyzed" |
| A worker that lost its job cannot report on it | Lease with the attempt number as fencing token; job and analysis finished in one transaction | [journal-jobs.test.ts](../test/journal-jobs.test.ts): "a worker that lost its lease can neither finish nor fail the job", "a job and its analysis are stored together or not at all"; github-worker.test.ts: "a worker that is slower than its lease does not overwrite the worker that took over" |
| Replay cost bounded | Twins and replays share one read per pull request per reconciliation pass | github-worker.test.ts: "many twins of one pull request cost one read per pass, and each pull request gets its own" |
| Missed updates found | Sweep of open pull requests updated recently, with incomplete lists reported | github-worker.test.ts: "an update whose webhook never arrived is found, read, and not queued again"; [github-updates.test.ts](../test/github-updates.test.ts): "a failure on the first page is unknown and on a later page is partial" |
| Policy read only from the exact base revision | `readGitHubBasePolicy` in [github-policy.ts](../src/providers/github-policy.ts) requests the base SHA and sets `source` itself | [github-policy.test.ts](../test/github-policy.test.ts): "the request names the base revision and encodes each path segment", "a source inside the file is replaced by the revision that was read" |
| Policy content kept out of problem messages | Messages name schema paths, not values | github-policy.test.ts: "a schema problem names where the policy is wrong but never what the file says" |
| No secrets, payload text, or repository names in worker logs | Fixed log fields; an unexpected error logs only its class name | github-worker.test.ts: "logs carry no secret, payload text, repository name, or policy text", "an unexpected error schedules a retry and logs only its class name" |
| Journal migration is all or nothing | Version 1 is migrated in one transaction | journal-jobs.test.ts: "a version 1 journal keeps its jobs, and a claimed one goes back to the queue", "a migration that fails leaves the version 1 journal as it was" |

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
- GitHub's webhook signature covers the body only. It has no timestamp and does not cover the delivery id header, so a captured request stays valid forever. Body-digest deduplication gives a replay no job of its own, and reconciliation limits replays to one read per pull request per pass. Each replay still adds a small journal row, so the receiver must still be served only over TLS.
- A genuine byte-identical twin cannot be told apart from a replay. For a pull request it is covered by the next reconciliation pass. For any other subject it is recorded and gets no job.
- The worker has no API budget, and its limits on missed updates and failed jobs are listed in [ADR 0008](adr/0008-worker-reads-the-provider.md#limits).
- The local delivery journal stores raw payloads and analyses (snapshot, policy, and trace), which can include private repository data. Nothing is deleted from it. Its file permissions and retention are an operator responsibility until retention controls ship.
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
