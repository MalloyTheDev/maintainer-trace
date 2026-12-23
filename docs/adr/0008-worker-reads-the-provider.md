# ADR 0008: Every job reads the pull request again from the provider

- Status: accepted
- Date: 2026-12-23

## Context

The journal ([ADR 0006](0006-local-delivery-journal.md)) queues a job per delivery. Deliveries can be late, repeated, out of order, or missing, and a captured request can be replayed. A worker that analyzed the payload would turn each of those into a wrong or outdated report. Workers can also crash or stall while they hold a job.

## Decision

**A delivery is a signal, not a source of facts.** Every job reads the pull request again through the provider reader ([ADR 0007](0007-provider-conformance.md)). The stored payload, checked against its digest, supplies only the repository name. The pull request number, repository id, and installation id come from the journal record. A read whose repository id differs from the delivery's fails, because a repository name can be reused.

**The newest observation is current.** Analyses are appended, never replaced, and ordered by the time their read started. The order of deliveries does not matter.

**Jobs are held by lease.** A claim lasts five minutes by default and raises the job's attempt number, which is the fencing token. Finishing a job requires the claimed state and the same attempt number, in the same transaction that stores the analysis. A worker whose job was taken over cannot store a result. Expired claims return to the queue before the next claim.

**A reconciliation pass finds what deliveries missed.** It queues a fresh read for a pull request that has no open job, on three signals. A fourth reason, `incomplete_read`, is queued by the worker itself, as described under failures.

| Signal | Queued when |
|---|---|
| `out_of_order` | The pull request was not read since an out-of-order delivery arrived. That delivery's own job normally settles this first. |
| `identical_body` | The pull request was not read since a byte-identical twin arrived. A twin has no delivery job. |
| `missed_update` | The provider lists an open pull request with a later `updated_at` than the current analysis read, or that analysis is missing or was cut short on its last attempt. |

Twins are handled in the pass and not at ingest because a twin and a replayed capture look the same. A job per twin would let anyone with one captured request buy a full provider read with each replay. In the pass, all signals for a pull request share one read, so each worker's pass costs at most one read per pull request.

A cause is queued once. The same delivery, twin, or `updated_at` value never queues a second reconciliation job.

A job of either kind that used up its attempts on a retryable failure is different: until a read that started after the job was queued counts as current, each pass gives one more attempt to the newest such job of the pull request, unless another job for it is still open. An outage that outlasts every retry therefore delays an update but does not lose it.

**The policy comes from the exact base SHA.** The worker reads `.maintainer-trace.json` at the base SHA of the snapshot ([ADR 0004](0004-base-branch-policy.md)). A committed file cannot contain its own commit SHA, so the reader sets `source` and replaces any `source` in the file. A missing file is stored as `policy_not_found` and an unusable one as `policy_invalid`, both with the snapshot and without a trace.

**Failures are retried only when waiting can help.**

| Class | Reasons | Handling |
|---|---|---|
| Retryable | `provider_unreachable`, `unauthenticated`, `rate_limited`, `provider_error`, `malformed_response`, `internal_error`, an expired lease | Up to 8 attempts. The first wait is 30 seconds and each later one doubles, to 32 minutes before the eighth attempt. An expired lease is requeued without a wait. |
| Final | `permission_denied`, `installation_suspended`, `not_found_or_no_access`, `request_refused`, `delivery_unreadable`, `repository_mismatch` | Failed on the first attempt. |

A read that arrives incomplete because of a retryable failure, or because the pull request moved during the read, is retried the same way. On the last attempt it is stored with its gaps marked, and it does not count as current. For a delivery, one `incomplete_read` job with a full set of attempts is then queued, unless another job for the pull request is still open. A permanent gap, such as a missing permission for checks or GitHub's 3000-file limit, is stored at once and does count.

A failed policy read uses the same classes with a `policy_` prefix. The exception is `not_found_or_no_access`, which is stored as `policy_not_found`.

## Consequences

- Late, repeated, and out-of-order deliveries cannot put old state into an analysis.
- The snapshot, policy, and trace are stored together, so a decision can be replayed without the provider. Raw provider responses are not kept with them.
- Journal errors stop the worker. The lease returns its job to the next one.

## Limits

- There is no live GitHub transport yet ([issue #9](https://github.com/MalloyTheDev/maintainer-trace/issues/9)). The worker is a library exercised against recorded responses. It has no CLI command, and nothing processes real webhooks until that issue lands.
- Only deliveries with a pull request subject are analyzed. Issues, pushes, check runs, and statuses are ignored. A check that finishes later, or a policy change pushed to the base branch, does not trigger a new analysis by itself.
- The sweep for missed updates covers repositories that have sent at least one delivery, and open pull requests updated in the last three days. It skips updates younger than five minutes, because their webhook may still arrive. A missed close or merge is not found.
- A job with a final failure is not retried. The next pass can queue one reconciliation job for the same change. If that ends in a final failure too, the pull request waits until it changes or another signal arrives. The same holds when a job's last two attempts both ended in an expired lease, because the job itself may be what stops the worker.
- The newest observation is current even when it is worse than the one before, for example with unknown coverage. If a delivery's read was cut short on its last attempt, the `incomplete_read` job tries again, unless another job for the pull request was still open, and the sweep can queue one more within its window. If those are cut short too, the gaps stay until the pull request changes. Until a read counts as current, other jobs that ran out of attempts still get their turn, at most one per pass, so several deliveries in one outage can cost several reads.
- GitHub answers 404 both for a missing policy file and for one the credential may not read, so `policy_not_found` does not prove the file is absent.
- Each job costs a full read of the pull request. There is no budget control, and retry delays do not use the provider's rate-limit headers.
- A lease is not renewed. It must be longer than the longest read, or another worker repeats the work. The worker has no request timeout of its own: a request that never ends holds it, even after its lease or a stop signal, so the live transport must enforce one.
- Some work repeats at the rate of the passes: every repository that ever sent a delivery is swept, also after its installation is gone, and a job that keeps failing for a retryable reason gets one attempt. Each worker runs its own passes, including one at startup.
- Each pass checks every out-of-order delivery and twin in the journal while it holds the write lock. With 100,000 deliveries and 100,000 twins that took about 0.3 seconds in a local measurement.
- Nothing is deleted from the journal. Analyses hold private repository data and need the same care as the raw payloads.
