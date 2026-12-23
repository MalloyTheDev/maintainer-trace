import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IngressResponse } from "../../src/ingress/github-webhook.ts";
import type { SqliteDeliveryJournal, StoredAnalysis } from "../../src/ingress/journal.ts";
import { CassetteTransport, type CassetteInteraction } from "../../src/providers/cassette.ts";
import type { ProviderTransport } from "../../src/providers/types.ts";
import { GitHubDeliveryWorker, type GitHubWorkerOptions, type WorkerLogEvent } from "../../src/worker/github-worker.ts";
import { loadGitHubCassette } from "./cassettes.ts";
import { CURRENT_SECRET, delivery, fixtureBytes, harness, type DeliveryOptions } from "./webhooks.ts";

export const REPO_PATH = "/repos/example/renderer";
export const PULL_PATH = `${REPO_PATH}/pulls/42`;
export const BASE = "1".repeat(40);
export const HEAD = "2".repeat(40);
export const INSTALLATION = "77";
export const SUBJECT = "9001:pull_request:42";
export const POLICY_FILE = readFileSync(new URL("../../examples/policy.json", import.meta.url), "utf8");

/** GitHub's contents response for one file: base64 broken into 60-character lines. */
export function contentsBody(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(text),
    name: ".maintainer-trace.json",
    path: ".maintainer-trace.json",
    content: `${encoded.match(/.{1,60}/g)?.join("\n") ?? ""}\n`,
    ...extra,
  };
}

/** The recorded policy response at a base revision, or a replacement for it. */
export function policyResponse(response: Partial<CassetteInteraction> = {}, baseSha = BASE): CassetteInteraction {
  return {
    path: `${REPO_PATH}/contents/.maintainer-trace.json?ref=${baseSha}`,
    status: 200,
    ...(response.bodyText === undefined && response.error === undefined ? { body: contentsBody(POLICY_FILE) } : {}),
    ...response,
  };
}

export interface ReadOptions {
  cassette?: string;
  /** The provider's `updated_at`. The conformance cassettes do not record one; null leaves it out. */
  updatedAt?: string | null;
  headSha?: string;
  /** null ends the recording before the policy is asked for. */
  policy?: CassetteInteraction | null;
}

/** One complete read of pull request 42: a conformance recording followed by the policy file. */
export function recordedRead(options: ReadOptions = {}): CassetteInteraction[] {
  const { cassette = "current-and-stale-checks", updatedAt = "2026-12-01T10:00:00Z", headSha = HEAD } = options;
  const interactions = JSON.parse(
    JSON.stringify(loadGitHubCassette(cassette).interactions).replaceAll(HEAD, headSha),
  ) as CassetteInteraction[];
  for (const item of interactions) {
    if (item.path === PULL_PATH && item.status === 200 && item.body !== undefined && updatedAt !== null) {
      (item.body as Record<string, unknown>).updated_at = updatedAt;
    }
  }
  const { policy = policyResponse() } = options;
  return policy === null ? interactions : [...interactions, policy];
}

export function updateEntry(number: number, updatedAt: string, repositoryId = 9001): Record<string, unknown> {
  return { number, updated_at: updatedAt, base: { repo: { id: repositoryId } } };
}

/** One page of the repository's recently updated pull requests. */
export function updatesPage(
  entries: unknown[],
  options: { page?: number; next?: number; repo?: string } = {},
): CassetteInteraction {
  const page = options.page ?? 1;
  return {
    path: `/repos/${options.repo ?? "example/renderer"}/pulls?state=open&sort=updated&direction=desc&per_page=100&page=${page}`,
    status: 200,
    ...(options.next === undefined
      ? {}
      : { headers: { link: `<https://api.github.invalid/x?page=${options.next}>; rel="next"` } }),
    body: entries,
  };
}

/** Runs `action` once, while the first request of a read is in flight. */
export function duringFirstRequest(transport: ProviderTransport, action: () => unknown): ProviderTransport {
  let pending = true;
  return {
    async get(path) {
      if (pending) {
        pending = false;
        await action();
      }
      return transport.get(path);
    },
  };
}

export class TestClock {
  #ms: number;

  constructor(start: string) {
    this.#ms = Date.parse(start);
  }

  readonly now = (): Date => new Date(this.#ms);

  iso(): string {
    return this.now().toISOString();
  }

  set(value: string): void {
    this.#ms = Date.parse(value);
  }

  advance(milliseconds: number): void {
    this.#ms += milliseconds;
  }
}

export interface WorkerHarness {
  clock: TestClock;
  journal: SqliteDeliveryJournal;
  worker: GitHubDeliveryWorker;
  logs: WorkerLogEvent[];
  /** Installation ids the worker asked a transport for, in order. */
  asked: string[];
  /** Another worker on the same journal, clock, log, and recordings. */
  another(options?: Partial<GitHubWorkerOptions>): GitHubDeliveryWorker;
  /** Queues the recording for the next transport the worker asks for. */
  play(interactions: CassetteInteraction[], wrap?: (transport: ProviderTransport) => ProviderTransport): void;
  /** Queues an arbitrary transport. */
  playTransport(transport: ProviderTransport): void;
  /** Sends a webhook fixture, or edited bytes, through the real ingress, received now. */
  receive(body: string | Uint8Array, options?: DeliveryOptions): IngressResponse;
  /** Runs jobs until none is ready and returns how many ran. */
  drain(): Promise<number>;
  analyses(): StoredAnalysis[];
  /** Fails when a recording was not requested in full. */
  assertAllPlayed(): void;
}

export function workerHarness(
  options: Partial<GitHubWorkerOptions> = {},
  settings: { location?: string; start?: string } = {},
): WorkerHarness {
  const clock = new TestClock(settings.start ?? "2026-12-01T10:00:01.000Z");
  const { ingress, journal } = harness([CURRENT_SECRET], settings.location ?? ":memory:");
  const logs: WorkerLogEvent[] = [];
  const asked: string[] = [];
  const queue: ProviderTransport[] = [];
  const cassettes: CassetteTransport[] = [];
  let unrecorded = 0;
  const another = (more: Partial<GitHubWorkerOptions> = {}): GitHubDeliveryWorker => new GitHubDeliveryWorker({
    journal,
    logger: (event) => logs.push(event),
    now: clock.now,
    transportFor: (installationId) => {
      asked.push(installationId);
      const transport = queue.shift();
      // The worker turns an exception into a retry, so it is also counted here.
      if (transport === undefined) unrecorded += 1;
      assert.ok(transport, "the worker asked for a transport that no recording was queued for");
      return transport;
    },
    ...options,
    ...more,
  });
  const worker = another();
  return {
    clock,
    journal,
    worker,
    logs,
    asked,
    another,
    play(interactions, wrap = (transport) => transport) {
      const cassette = new CassetteTransport({ name: `recording ${cassettes.length + 1}`, interactions });
      cassettes.push(cassette);
      queue.push(wrap(cassette));
    },
    playTransport(transport) {
      queue.push(transport);
    },
    receive(body, more = {}) {
      const bytes = typeof body === "string" ? fixtureBytes(body) : body;
      return ingress.receive(delivery(bytes, { receivedAt: clock.iso(), ...more }));
    },
    async drain() {
      let count = 0;
      while (await worker.processNext()) count += 1;
      return count;
    },
    analyses: () => journal.analyses(INSTALLATION, SUBJECT),
    assertAllPlayed() {
      assert.equal(unrecorded, 0, "the worker read more often than was recorded");
      assert.equal(queue.length, 0, "a queued recording was never used");
      assert.deepEqual(cassettes.flatMap((cassette) => cassette.unconsumed()), []);
    },
  };
}

/** Webhook fixture bytes with text replaced, to be signed as a different delivery. */
export function editedFixture(name: string, ...edits: [from: string, to: string][]): Uint8Array {
  let text = new TextDecoder().decode(fixtureBytes(name));
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `${name} does not contain ${from}`);
    text = text.replaceAll(from, to);
  }
  return new TextEncoder().encode(text);
}
