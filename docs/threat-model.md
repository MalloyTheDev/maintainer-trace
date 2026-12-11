# Threat model

Document status: initial design threat model, 2026-09-02. It does not certify a deployed system because no deployed service exists.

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
