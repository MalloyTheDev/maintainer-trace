import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "../canonical.ts";
import { assertInputs, evaluate } from "../engine.ts";
import {
  DEFAULT_LEASE_MS,
  LeaseLostError,
  type ClaimedJob,
  type DeliveryJournal,
  type DeliveryReference,
  type JobResult,
  type NewAnalysis,
  type ReconciliationReason,
} from "../ingress/journal.ts";
import type { ChangeSnapshot } from "../model.ts";
import { DEFAULT_POLICY_PATH, readGitHubBasePolicy } from "../providers/github-policy.ts";
import { listUpdatedPullRequests } from "../providers/github-updates.ts";
import { GITHUB_NAME, collectGitHubPullRequest } from "../providers/github.ts";
import type { ProviderCollectionResult, ProviderFailure, ProviderTransport } from "../providers/types.ts";

const MINUTE = 60_000;

/** Failures that a later attempt can plausibly get past without anyone acting. */
const RETRYABLE: ReadonlySet<ProviderFailure> = new Set([
  "provider_unreachable",
  "unauthenticated",
  "rate_limited",
  "provider_error",
  "malformed_response",
]);

export type WorkerOutcome =
  | "analyzed"
  | "ignored"
  | "retry_scheduled"
  | "failed"
  | "lease_lost"
  | "claims_released"
  | "reconciliation_queued"
  | "sweep_incomplete";

/**
 * A structured log event. Like the ingress log, it has no field that could
 * hold payload text, a repository name, or a credential. `error` is the class
 * name of an unexpected exception, never its message.
 */
export interface WorkerLogEvent {
  outcome: WorkerOutcome;
  jobId?: number;
  kind?: ClaimedJob["kind"];
  trigger?: ReconciliationReason | "delivery";
  attempts?: number;
  reason?: string;
  error?: string;
  traceId?: string;
  repositoryId?: string;
  count?: number;
}

export interface GitHubWorkerOptions {
  journal: DeliveryJournal;
  /**
   * Returns the transport that reads as one installation. The transport owns
   * the credential; the worker and the journal never see it. It must end every
   * request within a time limit well under `leaseMs`: a request that never
   * settles would hold the worker, even after its lease and its abort signal.
   */
  transportFor(installationId: string): ProviderTransport | Promise<ProviderTransport>;
  logger?: (event: WorkerLogEvent) => void;
  now?: () => Date;
  policyPath?: string;
  /** Must exceed the longest expected read of one pull request. */
  leaseMs?: number;
  maxAttempts?: number;
  /** First retry delay. Each later one doubles, up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** How far back the sweep for missed updates looks. */
  sweepWindowMs?: number;
  /** Updates younger than this are left alone, because their webhook may still arrive. */
  sweepGraceMs?: number;
  sweepMaxPages?: number;
}

export interface ReconciliationReport {
  /** Jobs that had run out of attempts and get one more. */
  revived: number;
  /** Jobs queued for out-of-order deliveries and byte-identical twins. */
  signals: number;
  /** Jobs queued for updates that no analysis has seen. */
  missedUpdates: number;
  /** Repositories whose list of updates was not read completely. */
  incompleteRepositories: number;
}

type Attempt =
  | { kind: "finished"; result: JobResult }
  | { kind: "stopped"; reason: string; retry: boolean; error?: string };

function stopped(reason: string, retry: boolean): Attempt {
  return { kind: "stopped", reason, retry };
}

function pullRequestNumber(subjectKey: string | null): number | undefined {
  const match = /^\d+:pull_request:([1-9]\d*)$/.exec(subjectKey ?? "");
  return match === null ? undefined : Number(match[1]);
}

type CollectedPullRequest = Extract<ProviderCollectionResult, { status: "collected" }>;

/**
 * Why another read could give a better snapshot than this one, or undefined
 * when it could not. A permanent gap, such as a missing permission or GitHub's
 * file limit, is not a reason to read again.
 */
function transientGap({ revision, collections }: CollectedPullRequest): string | undefined {
  if (revision.stable === false) return "subject_moved";
  return [
    ...collections.files.failures,
    ...collections.checks.failures,
    ...collections.relatedChanges.failures,
    ...(revision.failure === undefined ? [] : [revision.failure]),
  ].find((failure) => RETRYABLE.has(failure));
}

/** The provider's `updated_at` for the state that was read. */
function subjectUpdatedAt(result: CollectedPullRequest): string | null {
  const { updated_at: value } = result.store.resolve(result.subject.payload) as { updated_at?: unknown };
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

/**
 * Turns queued webhook deliveries into stored decision traces.
 *
 * A delivery only says that a pull request changed. Its payload supplies the
 * repository name and nothing else: every job reads the pull request again
 * from the provider, so a late, repeated, or out-of-order delivery can never
 * put old state into an analysis. The newest read, not the newest delivery, is
 * the current analysis.
 */
export class GitHubDeliveryWorker {
  readonly #options: Required<GitHubWorkerOptions>;

  constructor(options: GitHubWorkerOptions) {
    this.#options = {
      logger: () => {},
      now: () => new Date(),
      policyPath: DEFAULT_POLICY_PATH,
      leaseMs: DEFAULT_LEASE_MS,
      maxAttempts: 8,
      retryDelayMs: 30_000,
      maxRetryDelayMs: 60 * MINUTE,
      sweepWindowMs: 3 * 24 * 60 * MINUTE,
      sweepGraceMs: 5 * MINUTE,
      sweepMaxPages: 10,
      ...options,
    };
    for (const name of ["leaseMs", "maxAttempts", "retryDelayMs", "maxRetryDelayMs", "sweepWindowMs", "sweepMaxPages"] as const) {
      if (!Number.isSafeInteger(this.#options[name]) || this.#options[name] < 1) {
        throw new Error(`${name} must be a positive integer`);
      }
    }
    if (!Number.isSafeInteger(this.#options.sweepGraceMs) || this.#options.sweepGraceMs < 0) {
      throw new Error("sweepGraceMs must be zero or a positive integer");
    }
  }

  #now(): string {
    return this.#options.now().toISOString();
  }

  /** Runs one job. Returns false when nothing is ready. */
  async processNext(): Promise<boolean> {
    const { journal, logger, leaseMs, maxAttempts, retryDelayMs, maxRetryDelayMs } = this.#options;
    const released = journal.releaseExpiredClaims(this.#now(), { maxAttempts });
    if (released.requeued + released.failed > 0) {
      logger({ outcome: "claims_released", count: released.requeued + released.failed });
    }
    const job = journal.claimNextJob(this.#now(), { leaseMs });
    if (job === undefined) return false;

    const context = { jobId: job.jobId, kind: job.kind, trigger: job.reason ?? "delivery" as const, attempts: job.attempts };
    let attempt: Attempt;
    try {
      attempt = await this.#attempt(job);
    } catch (error) {
      attempt = {
        kind: "stopped",
        reason: "internal_error",
        retry: true,
        error: error instanceof Error ? error.constructor.name : typeof error,
      };
    }

    const finishedAt = this.#now();
    try {
      if (attempt.kind === "finished") {
        journal.completeJob(job, finishedAt, attempt.result);
        const { result } = attempt;
        logger(result.kind === "ignored"
          ? { outcome: "ignored", ...context, reason: result.reason }
          : {
            outcome: "analyzed",
            ...context,
            reason: result.analysis.outcome,
            ...(result.analysis.trace ? { traceId: result.analysis.trace.traceId } : {}),
          });
      } else {
        const retry = attempt.retry && job.attempts < maxAttempts;
        const delay = Math.min(retryDelayMs * 2 ** (job.attempts - 1), maxRetryDelayMs);
        journal.failJob(job, finishedAt, {
          reason: attempt.reason,
          retryAt: retry ? new Date(Date.parse(finishedAt) + delay).toISOString() : null,
          exhausted: attempt.retry && !retry,
        });
        logger({
          outcome: retry ? "retry_scheduled" : "failed",
          ...context,
          reason: attempt.reason,
          ...(attempt.error === undefined ? {} : { error: attempt.error }),
        });
      }
    } catch (error) {
      if (!(error instanceof LeaseLostError)) throw error;
      // Another worker holds the job now. Its result counts, not this one.
      logger({ outcome: "lease_lost", ...context });
    }
    return true;
  }

  /** Reads the repository name from a stored delivery, after checking its bytes. */
  #repositoryName(delivery: DeliveryReference): { owner: string; repo: string } | undefined {
    const body = this.#options.journal.payload(delivery.bodyDigest);
    if (body === undefined || sha256(body) !== delivery.bodyDigest) return undefined;
    let slug: unknown;
    try {
      slug = (JSON.parse(Buffer.from(body).toString("utf8")) as { repository?: { full_name?: unknown } })
        .repository?.full_name;
    } catch {
      return undefined;
    }
    const [owner, repo, ...rest] = typeof slug === "string" ? slug.split("/") : [];
    if (!owner || !repo || rest.length > 0 || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(repo)) return undefined;
    return { owner, repo };
  }

  async #attempt(job: ClaimedJob): Promise<Attempt> {
    const number = pullRequestNumber(job.subjectKey);
    if (number === undefined) {
      return { kind: "finished", result: { kind: "ignored", reason: "no_pull_request_subject" } };
    }
    const repository = this.#repositoryName(job.delivery);
    if (repository === undefined) return stopped("delivery_unreadable", false);

    const transport = await this.#options.transportFor(job.delivery.installationId);
    const observedAt = this.#now();
    const collected = await collectGitHubPullRequest(transport, { ...repository, number }, { observedAt });
    if (collected.status === "unavailable") return stopped(collected.reason, RETRYABLE.has(collected.reason));
    const { snapshot } = collected;
    // A repository name can be renamed away and reused by someone else.
    if (snapshot.repository.id !== job.delivery.repositoryId) return stopped("repository_mismatch", false);

    // An incomplete read is kept only when no attempt is left to better it.
    const gap = transientGap(collected);
    if (gap !== undefined && job.attempts < this.#options.maxAttempts) return stopped(gap, true);

    const policy = await readGitHubBasePolicy(transport, {
      ...repository,
      path: this.#options.policyPath,
      baseSha: snapshot.subject.baseSha!,
    }, collected.store);
    if (policy.status === "unavailable") return stopped(`policy_${policy.reason}`, RETRYABLE.has(policy.reason));

    const read = { observedAt, subjectUpdatedAt: gap === undefined ? subjectUpdatedAt(collected) : null, snapshot };
    return { kind: "finished", result: { kind: "analyzed", analysis: this.#evaluate(read, policy) } };
  }

  #evaluate(
    read: { observedAt: string; subjectUpdatedAt: string | null; snapshot: ChangeSnapshot },
    policy: Exclude<Awaited<ReturnType<typeof readGitHubBasePolicy>>, { status: "unavailable" }>,
  ): NewAnalysis {
    const without = { ...read, policy: null, trace: null };
    if (policy.status === "not_found") return { ...without, outcome: "policy_not_found", policyProblem: null };
    if (policy.status === "invalid") return { ...without, outcome: "policy_invalid", policyProblem: policy.problem };
    try {
      assertInputs(read.snapshot, policy.policy);
    } catch (error) {
      // The engine's input errors name fields and limits, not policy content.
      return { ...without, outcome: "policy_invalid", policyProblem: (error as Error).message };
    }
    return {
      ...read,
      outcome: "evaluated",
      policy: policy.policy,
      trace: evaluate(read.snapshot, policy.policy, this.#now()),
      policyProblem: null,
    };
  }

  /**
   * Queues a fresh read for every pull request that may be out of date: those
   * whose job ran out of attempts, those with an out-of-order delivery or a
   * byte-identical twin that no later read has covered, and those the provider says changed since the last read.
   * When `signal` aborts, it stops before the next repository.
   */
  async reconcile(signal?: AbortSignal): Promise<ReconciliationReport> {
    const { journal, logger } = this.#options;
    const report: ReconciliationReport = {
      revived: journal.reviveExhaustedJobs(this.#now()),
      signals: journal.enqueueSignalReconciliations(this.#now()),
      missedUpdates: 0,
      incompleteRepositories: 0,
    };
    for (const delivery of journal.latestDeliveries()) {
      if (signal?.aborted) break;
      const { queued, problem, error } = await this.#sweep(delivery);
      report.missedUpdates += queued;
      if (problem !== undefined) {
        report.incompleteRepositories += 1;
        logger({
          outcome: "sweep_incomplete",
          repositoryId: delivery.repositoryId,
          reason: problem,
          ...(error === undefined ? {} : { error }),
        });
      }
    }
    const count = report.revived + report.signals + report.missedUpdates;
    if (count > 0) logger({ outcome: "reconciliation_queued", count });
    return report;
  }

  async #sweep(delivery: DeliveryReference): Promise<{ queued: number; problem?: string; error?: string }> {
    const { journal, transportFor, now, sweepWindowMs, sweepGraceMs, sweepMaxPages } = this.#options;
    const repository = this.#repositoryName(delivery);
    if (repository === undefined) return { queued: 0, problem: "delivery_unreadable" };
    const startedAt = now().getTime();
    let updates;
    try {
      updates = await listUpdatedPullRequests(await transportFor(delivery.installationId), repository, {
        since: new Date(startedAt - sweepWindowMs).toISOString(),
        maxPages: sweepMaxPages,
      });
    } catch (error) {
      // One unreadable repository must not stop the others from being swept.
      return { queued: 0, problem: "internal_error", error: error instanceof Error ? error.constructor.name : typeof error };
    }
    let queued = 0;
    for (const item of updates.items) {
      if (item.repositoryId !== delivery.repositoryId) return { queued, problem: "repository_mismatch" };
      if (Date.parse(item.updatedAt) > startedAt - sweepGraceMs) continue;
      const added = journal.enqueueStaleSubject({
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectKey: `${delivery.repositoryId}:pull_request:${item.number}`,
        deliveryKey: delivery.deliveryKey,
        providerUpdatedAt: item.updatedAt,
      }, this.#now());
      if (added) queued += 1;
    }
    return updates.coverage === "complete"
      ? { queued }
      : { queued, problem: updates.failure ?? "page_limit_or_malformed_entries" };
  }

  /**
   * Works until `signal` aborts, then finishes the job in hand and returns.
   * Journal errors are not caught: without its journal a worker must stop, and
   * the lease hands its job to the next one.
   */
  async run(signal: AbortSignal, options: { pollMs?: number; reconcileMs?: number } = {}): Promise<void> {
    const pollMs = options.pollMs ?? 1000;
    const reconcileMs = options.reconcileMs ?? 15 * MINUTE;
    let reconcileAt = -Infinity;
    while (!signal.aborted) {
      if (this.#options.now().getTime() >= reconcileAt) {
        await this.reconcile(signal);
        reconcileAt = this.#options.now().getTime() + reconcileMs;
      }
      if (signal.aborted || await this.processNext()) continue;
      await sleep(pollMs, undefined, { signal }).catch(() => {});
    }
  }
}
