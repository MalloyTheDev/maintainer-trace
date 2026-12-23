import type {
  ChangedFile,
  ChangeSnapshot,
  CheckRecord,
  CheckState,
  RelatedChange,
  SubjectRef,
} from "../model.ts";
import { PayloadStore, jsonPointer, type PayloadRef } from "./payload-store.ts";
import {
  TransportError,
  type ChangeRequestLocator,
  type CollectOptions,
  type CoverageState,
  type ProviderAdapter,
  type ProviderCollection,
  type ProviderCollectionResult,
  type ProviderFailure,
  type ProviderItem,
  type ProviderResponse,
  type ProviderTransport,
  type RevisionCheck,
} from "./types.ts";

export { TransportError };

export type GitHubTransport = ProviderTransport;
export type PullRequestLocator = ChangeRequestLocator;
export type GitHubCollectionResult = ProviderCollectionResult;

/** GitHub lists at most 3000 files for a pull request. */
export const GITHUB_FILE_LIST_LIMIT = 3000;
/** References beyond this many in one description are reported, not fetched. */
export const MAX_RELATED_REFERENCES = 20;

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** An owner or repository name GitHub could have issued. "." and ".." would change the request path. */
export const GITHUB_NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const PLATFORM_SUFFIX = /^(.+?) \(([^()]+)\)$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function int(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

function timestamp(value: unknown): string | undefined {
  return typeof value === "string" && RFC3339.test(value) && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

function header(response: ProviderResponse, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function messageOf(body: unknown): string {
  return isRecord(body) && typeof body.message === "string" ? body.message : "";
}

/** Maps an HTTP failure to a reason without trusting anything but status, headers, and GitHub's message. */
export function classifyFailure(response: ProviderResponse, body: unknown): ProviderFailure {
  const message = messageOf(body).toLowerCase();
  if (response.status === 401) return "unauthenticated";
  if (
    response.status === 429
    || (response.status === 403 && (header(response, "x-ratelimit-remaining") === "0" || message.includes("rate limit")))
  ) {
    return "rate_limited";
  }
  // Observed behavior, not documented by GitHub: a suspended installation answers
  // 403 with "suspended" in the message. The live verification record must confirm it.
  if (response.status === 403 && message.includes("suspended")) return "installation_suspended";
  if (response.status === 403) return "permission_denied";
  if (response.status === 404 || response.status === 410) return "not_found_or_no_access";
  return response.status >= 500 || response.status === 408 ? "provider_error" : "request_refused";
}

/**
 * Splits a GitHub check or status name such as "test (linux)" into the check
 * name and the platform a maintainer policy refers to. Names without a single
 * trailing parenthetical keep their full text and have no platform.
 */
export function splitCheckName(name: string): { name: string; platform?: string } {
  const match = PLATFORM_SUFFIX.exec(name);
  if (!match) return { name };
  return { name: match[1]!, platform: match[2]!.trim().toLowerCase() };
}

/** Maps a GitHub check run to a check state. Only a completed success passes. */
export function checkRunState(status: unknown, conclusion: unknown): CheckState {
  if (status !== "completed") return "pending";
  switch (conclusion) {
    case "success":
      return "pass";
    case "failure":
    case "timed_out":
    case "action_required":
    // Defensive: startup_failure is not a documented check run conclusion. The
    // documented ones are action_required, cancelled, failure, neutral, success,
    // skipped, stale, and timed_out.
    case "startup_failure":
      return "fail";
    case "cancelled":
      return "cancelled";
    default:
      // neutral, skipped, stale, and anything new are not evidence of passing.
      return "unknown";
  }
}

/** Maps a legacy commit status state to a check state. */
export function commitStatusState(state: unknown): CheckState {
  switch (state) {
    case "success":
      return "pass";
    case "failure":
    case "error":
      return "fail";
    case "pending":
      return "pending";
    default:
      return "unknown";
  }
}

const FILE_STATUS: Record<string, ChangedFile["status"]> = {
  added: "added",
  copied: "added",
  modified: "modified",
  changed: "modified",
  unchanged: "modified",
  removed: "removed",
  renamed: "renamed",
};

function stripCode(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/~~~[\s\S]*?(~~~|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

export interface IssueReference {
  owner?: string;
  repo?: string;
  number: number;
  text: string;
}

/**
 * Finds explicit `#123` and `owner/repo#123` references in Markdown, ignoring
 * code spans and fenced code. Returns each reference once, in order.
 */
export function findIssueReferences(markdown: string): IssueReference[] {
  const pattern = /(?<![\w/#.-])(?:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100}))?#([1-9]\d{0,9})\b/g;
  const seen = new Set<string>();
  const references: IssueReference[] = [];
  for (const match of stripCode(markdown).matchAll(pattern)) {
    const [text, owner, repo, digits] = match;
    const number = Number(digits);
    if (!Number.isSafeInteger(number)) continue;
    const key = `${owner?.toLowerCase() ?? ""}/${repo?.toLowerCase() ?? ""}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push({ ...(owner && repo ? { owner, repo } : {}), number, text });
  }
  return references;
}

interface FetchedJson {
  ok: true;
  body: unknown;
  digest: string;
  locator: string;
  response: ProviderResponse;
}

interface FetchFailure {
  ok: false;
  reason: ProviderFailure;
  detail: string;
}

/** Reads GitHub through a transport, storing every response byte for byte. */
export class GitHubReader {
  readonly #transport: GitHubTransport;
  readonly #store: PayloadStore;

  constructor(transport: GitHubTransport, store: PayloadStore) {
    this.#transport = transport;
    this.#store = store;
  }

  async get(path: string): Promise<FetchedJson | FetchFailure> {
    let response: ProviderResponse;
    try {
      response = await this.#transport.get(path);
    } catch (error) {
      if (error instanceof TransportError) {
        return { ok: false, reason: "provider_unreachable", detail: "no response" };
      }
      throw error;
    }
    const locator = `GET ${path}`;
    const digest = this.#store.put(locator, response.body);
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(response.body).toString("utf8"));
    } catch {
      body = undefined;
    }
    if (response.status < 200 || response.status > 299) {
      const reason = classifyFailure(response, body);
      return { ok: false, reason, detail: `HTTP ${response.status}` };
    }
    if (body === undefined) {
      return { ok: false, reason: "malformed_response", detail: "response body is not JSON" };
    }
    return { ok: true, body, digest, locator, response };
  }

  ref(fetched: FetchedJson, pointer = ""): PayloadRef {
    return this.#store.ref(fetched.digest, fetched.locator, pointer);
  }
}

function failureText(failure: FetchFailure): string {
  return failure.reason === "provider_unreachable"
    ? "no response from provider"
    : `${failure.reason.replaceAll("_", " ")} (${failure.detail})`;
}

/**
 * Decides whether to request another page. GitHub's `Link` header names the
 * next page with an absolute URL; that URL is never followed. Only its page
 * number is read, and the next request is built from the canonical path, so a
 * hostile header cannot redirect the reader to another host or resource.
 *
 * Reading only the page number is valid because the endpoints read here are
 * page-numbered. Do not reuse this for cursor-paginated endpoints, whose next
 * link carries a cursor that this function would discard.
 */
export function nextPage(response: ProviderResponse, current: number): number | "malformed" | undefined {
  const link = header(response, "link");
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="([^"]+)"\s*$/.exec(part);
    if (!match || !match[2]!.split(/\s+/).includes("next")) continue;
    let page: number;
    try {
      page = Number(new URL(match[1]!).searchParams.get("page"));
    } catch {
      return "malformed";
    }
    return page === current + 1 ? page : "malformed";
  }
  return undefined;
}

function withPage(path: string, perPage: number, page: number): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}per_page=${perPage}&page=${page}`;
}

interface PageVisitor {
  /** Returns the items in one page body, or undefined when the page is malformed. */
  items(body: unknown): unknown[] | undefined;
}

interface PagedResult {
  pages: { fetched: FetchedJson; entries: unknown[] }[];
  coverage: CoverageState;
  omissions: string[];
  failure?: ProviderFailure;
}

async function collectPages(
  reader: GitHubReader,
  label: string,
  path: string,
  perPage: number,
  maxPages: number,
  visitor: PageVisitor,
): Promise<PagedResult> {
  const pages: PagedResult["pages"] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const fetched = await reader.get(withPage(path, perPage, page));
    if (!fetched.ok) {
      const omission = `${label}: page ${page} unavailable, ${failureText(fetched)}`;
      return {
        pages,
        coverage: page === 1 ? "unknown" : "partial",
        omissions: [omission],
        failure: fetched.reason,
      };
    }
    const entries = visitor.items(fetched.body);
    if (entries === undefined) {
      return {
        pages,
        coverage: page === 1 ? "unknown" : "partial",
        omissions: [`${label}: page ${page} had an unexpected shape`],
        failure: "malformed_response",
      };
    }
    pages.push({ fetched, entries });
    const next = nextPage(fetched.response, page);
    if (next === "malformed") {
      return {
        pages,
        coverage: "partial",
        omissions: [`${label}: page ${page} had an unusable Link header; later pages were not read`],
        failure: "malformed_response",
      };
    }
    if (next === undefined) {
      return { pages, coverage: "complete", omissions: [] };
    }
  }
  return {
    pages,
    coverage: "partial",
    omissions: [`${label}: stopped after ${maxPages} pages`],
  };
}

function normalizeFile(entry: unknown): ChangedFile | string {
  if (!isRecord(entry)) return "an entry was not an object";
  const path = str(entry, "filename");
  if (!path) return "an entry had no filename";
  const rawStatus = str(entry, "status");
  const status = rawStatus === undefined ? undefined : FILE_STATUS[rawStatus];
  if (!status) return `${path} has unrecognized status ${JSON.stringify(rawStatus ?? null)}`;
  const file: ChangedFile = { path, status };
  const additions = int(entry, "additions");
  const deletions = int(entry, "deletions");
  if (additions !== undefined) file.additions = additions;
  if (deletions !== undefined) file.deletions = deletions;
  const previous = str(entry, "previous_filename");
  if (previous && (rawStatus === "renamed" || rawStatus === "copied")) {
    file.previousPath = previous;
  }
  return file;
}

async function collectFiles(
  reader: GitHubReader,
  locator: PullRequestLocator,
  reportedCount: number,
  perPage: number,
): Promise<ProviderCollection<ChangedFile>> {
  const maxPages = Math.ceil(GITHUB_FILE_LIST_LIMIT / perPage);
  const result = await collectPages(
    reader,
    "files",
    `/repos/${locator.owner}/${locator.repo}/pulls/${locator.number}/files`,
    perPage,
    maxPages,
    { items: (body) => (Array.isArray(body) ? body : undefined) },
  );
  const items: ProviderItem<ChangedFile>[] = [];
  const omissions = [...result.omissions];
  let coverage = result.coverage;
  let dropped = 0;
  for (const { fetched, entries } of result.pages) {
    entries.forEach((entry, index) => {
      const normalized = normalizeFile(entry);
      if (typeof normalized === "string") {
        dropped += 1;
        omissions.push(`files: ${normalized}; it was left out`);
        if (coverage === "complete") coverage = "partial";
        return;
      }
      items.push({ value: normalized, payload: reader.ref(fetched, jsonPointer(index)) });
    });
  }

  if (coverage !== "unknown") {
    if (reportedCount > GITHUB_FILE_LIST_LIMIT) {
      omissions.push(
        `files: the pull request reports ${reportedCount} changed files; GitHub lists at most ${GITHUB_FILE_LIST_LIMIT}`,
      );
      coverage = "partial";
    } else if (result.coverage === "complete" && items.length + dropped !== reportedCount) {
      omissions.push(
        `files: collected ${items.length} of the ${reportedCount} changed files the pull request reports`,
      );
      coverage = "partial";
    }
  }
  return { items, coverage, omissions, failures: result.failure === undefined ? [] : [result.failure] };
}

function checkRecord(
  name: string,
  state: CheckState,
  headSha: string,
  url: string | undefined,
  completedAt: string | undefined,
): CheckRecord {
  const split = splitCheckName(name);
  return {
    name: split.name,
    ...(split.platform ? { platform: split.platform } : {}),
    state,
    headSha,
    ...(url ? { url } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
}

function worse(left: CoverageState, right: CoverageState): CoverageState {
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === "partial" || right === "partial") return "partial";
  return "complete";
}

async function collectChecks(
  reader: GitHubReader,
  locator: PullRequestLocator,
  headSha: string,
  perPage: number,
): Promise<ProviderCollection<CheckRecord>> {
  const base = `/repos/${locator.owner}/${locator.repo}/commits/${headSha}`;
  const items: ProviderItem<CheckRecord>[] = [];
  const omissions: string[] = [];

  let runTotal: number | undefined;
  const runs = await collectPages(reader, "checks", `${base}/check-runs?filter=latest`, perPage, 10, {
    items: (body) => {
      if (!isRecord(body) || !Array.isArray(body.check_runs)) return undefined;
      runTotal = int(body, "total_count");
      return body.check_runs;
    },
  });
  let runCoverage = runs.coverage;
  omissions.push(...runs.omissions);
  let runCount = 0;
  for (const { fetched, entries } of runs.pages) {
    entries.forEach((entry, index) => {
      const ref = reader.ref(fetched, jsonPointer("check_runs", index));
      const name = isRecord(entry) ? str(entry, "name") : undefined;
      const runSha = isRecord(entry) ? str(entry, "head_sha") : undefined;
      if (!isRecord(entry) || !name || !runSha || !SHA.test(runSha)) {
        omissions.push("checks: a check run without a name or head SHA was left out");
        if (runCoverage === "complete") runCoverage = "partial";
        return;
      }
      runCount += 1;
      if (runSha !== headSha) {
        omissions.push(`checks: check run "${name}" reports head SHA ${runSha}, not ${headSha}`);
      }
      items.push({
        value: checkRecord(
          name,
          checkRunState(entry.status, entry.conclusion),
          runSha,
          httpsUrl(entry.html_url),
          timestamp(entry.completed_at),
        ),
        payload: ref,
      });
    });
  }
  if (runs.coverage === "complete" && runTotal !== undefined && runCount < runTotal) {
    omissions.push(`checks: collected ${runCount} of ${runTotal} check runs`);
    runCoverage = "partial";
  }

  let statusTotal: number | undefined;
  const statuses = await collectPages(reader, "checks (commit statuses)", `${base}/status`, perPage, 10, {
    items: (body) => {
      if (!isRecord(body) || !Array.isArray(body.statuses)) return undefined;
      statusTotal = int(body, "total_count");
      return body.statuses;
    },
  });
  let statusCoverage = statuses.coverage;
  omissions.push(...statuses.omissions);
  let statusCount = 0;
  for (const { fetched, entries } of statuses.pages) {
    entries.forEach((entry, index) => {
      const context = isRecord(entry) ? str(entry, "context") : undefined;
      if (!isRecord(entry) || !context) {
        omissions.push("checks (commit statuses): a status without a context was left out");
        if (statusCoverage === "complete") statusCoverage = "partial";
        return;
      }
      statusCount += 1;
      items.push({
        value: checkRecord(
          context,
          commitStatusState(entry.state),
          headSha,
          httpsUrl(entry.target_url),
          entry.state === "pending" ? undefined : timestamp(entry.updated_at),
        ),
        payload: reader.ref(fetched, jsonPointer("statuses", index)),
      });
    });
  }
  if (statuses.coverage === "complete" && statusTotal !== undefined && statusCount < statusTotal) {
    omissions.push(`checks (commit statuses): collected ${statusCount} of ${statusTotal} statuses`);
    statusCoverage = "partial";
  }

  // Records bound to the evaluated head come first, so a stale record with the
  // same name can never be chosen ahead of a current one.
  items.sort((left, right) => Number(left.value.headSha !== headSha) - Number(right.value.headSha !== headSha));
  const failures = [runs.failure, statuses.failure].filter((failure) => failure !== undefined);
  return { items, coverage: worse(runCoverage, statusCoverage), omissions, failures };
}

async function collectRelated(
  reader: GitHubReader,
  locator: PullRequestLocator,
  body: string | undefined,
): Promise<ProviderCollection<RelatedChange>> {
  const items: ProviderItem<RelatedChange>[] = [];
  const omissions: string[] = [];
  const failures: ProviderFailure[] = [];
  let coverage: CoverageState = "complete";
  const sameRepository = (reference: IssueReference): boolean =>
    reference.owner === undefined
    || (reference.owner.toLowerCase() === locator.owner.toLowerCase()
      && reference.repo?.toLowerCase() === locator.repo.toLowerCase());

  const references = findIssueReferences(body ?? "")
    .filter((reference) => !(sameRepository(reference) && reference.number === locator.number));
  const seenNumbers = new Set<number>();
  let fetchedCount = 0;
  for (const reference of references) {
    if (!sameRepository(reference)) {
      omissions.push(`relatedChanges: cross-repository reference ${reference.text} was not collected`);
      coverage = "partial";
      continue;
    }
    if (seenNumbers.has(reference.number)) continue;
    seenNumbers.add(reference.number);
    if (fetchedCount >= MAX_RELATED_REFERENCES) {
      omissions.push(`relatedChanges: references after the first ${MAX_RELATED_REFERENCES} were not collected`);
      coverage = "partial";
      break;
    }
    fetchedCount += 1;
    // The issues endpoint serves both issues and pull requests. The id it returns
    // is an issue id, not a pull request id, and the merged state below relies on
    // pull_request.merged_at, which must be confirmed against live GitHub.
    const fetched = await reader.get(`/repos/${locator.owner}/${locator.repo}/issues/${reference.number}`);
    if (!fetched.ok) {
      omissions.push(`relatedChanges: #${reference.number} could not be read, ${failureText(fetched)}`);
      failures.push(fetched.reason);
      coverage = "partial";
      continue;
    }
    const issue = fetched.body;
    const id = isRecord(issue) ? int(issue, "id") : undefined;
    const number = isRecord(issue) ? int(issue, "number") : undefined;
    const title = isRecord(issue) ? str(issue, "title") : undefined;
    const url = isRecord(issue) ? httpsUrl(issue.html_url) : undefined;
    const rawState = isRecord(issue) ? issue.state : undefined;
    if (!isRecord(issue) || !id || number !== reference.number || !title || !url || (rawState !== "open" && rawState !== "closed")) {
      omissions.push(`relatedChanges: #${reference.number} had an unexpected shape`);
      coverage = "partial";
      continue;
    }
    const pull = isRecord(issue.pull_request) ? issue.pull_request : undefined;
    const merged = pull !== undefined && typeof pull.merged_at === "string";
    items.push({
      value: {
        id: String(id),
        number,
        type: pull ? "pull_request" : "issue",
        title,
        url,
        state: merged ? "merged" : rawState,
      },
      payload: reader.ref(fetched),
    });
  }
  return { items, coverage, omissions, failures };
}

interface PullRequestFacts {
  subject: SubjectRef;
  repository: ChangeSnapshot["repository"];
  changedFiles: number;
}

function pullRequestFacts(body: unknown, locator: PullRequestLocator): PullRequestFacts | undefined {
  if (!isRecord(body) || !isRecord(body.head) || !isRecord(body.base) || !isRecord(body.base.repo)) {
    return undefined;
  }
  const id = int(body, "id");
  const number = int(body, "number");
  const title = str(body, "title");
  const url = httpsUrl(body.html_url);
  const headSha = str(body.head, "sha");
  const baseSha = str(body.base, "sha");
  const repoId = int(body.base.repo, "id");
  const slug = str(body.base.repo, "full_name");
  const defaultBranch = str(body.base.repo, "default_branch");
  const changedFiles = int(body, "changed_files");
  if (
    !id || number !== locator.number || !title || !url || !headSha || !SHA.test(headSha)
    || !baseSha || !SHA.test(baseSha) || !repoId || !slug || !defaultBranch || changedFiles === undefined
  ) {
    return undefined;
  }
  const author = isRecord(body.user) ? str(body.user, "login") : undefined;
  const labels = Array.isArray(body.labels)
    ? [...new Set(body.labels.flatMap((label) => (isRecord(label) && str(label, "name") ? [label.name as string] : [])))]
    : [];
  const description = typeof body.body === "string" ? body.body : undefined;
  return {
    subject: {
      type: "pull_request",
      id: String(id),
      number,
      title,
      ...(description !== undefined ? { body: description } : {}),
      // GitHub shows a deleted account as "ghost".
      author: author ?? "ghost",
      url,
      baseSha,
      headSha,
      labels,
    },
    repository: { id: String(repoId), slug, defaultBranch },
    changedFiles,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as JsonRecord)[key]);
    Object.freeze(value);
  }
  return value;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Collects a bounded, revision-bound snapshot of a GitHub pull request.
 *
 * The pull request is read before and after the collections. If its head or
 * base moved in between, the snapshot is bound to the newer revision, and the
 * files and checks are marked unknown because they describe the older one.
 * Checks collected for the older head keep that head SHA, so the engine
 * reports them as stale instead of passing.
 */
export async function collectGitHubPullRequest(
  transport: GitHubTransport,
  locator: PullRequestLocator,
  options: CollectOptions,
): Promise<GitHubCollectionResult> {
  if (!GITHUB_NAME.test(locator.owner) || !GITHUB_NAME.test(locator.repo)) {
    throw new Error("Owner and repository must be GitHub names");
  }
  if (!Number.isSafeInteger(locator.number) || locator.number < 1) {
    throw new Error("Pull request number must be a positive integer");
  }
  if (!timestamp(options.observedAt)) {
    throw new Error("observedAt must be an RFC 3339 timestamp");
  }
  const perPage = options.perPage ?? 100;
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
    throw new Error("perPage must be an integer from 1 to 100");
  }
  const store = options.store ?? new PayloadStore();
  const reader = new GitHubReader(transport, store);
  const pullPath = `/repos/${locator.owner}/${locator.repo}/pulls/${locator.number}`;

  const first = await reader.get(pullPath);
  if (!first.ok) {
    return {
      status: "unavailable",
      reason: first.reason,
      omissions: [`pull request: ${failureText(first)}`],
      store,
    };
  }
  const facts = pullRequestFacts(first.body, locator);
  if (!facts) {
    return {
      status: "unavailable",
      reason: "malformed_response",
      omissions: ["pull request: response did not include the required identity and revision fields"],
      store,
    };
  }

  const files = await collectFiles(reader, locator, facts.changedFiles, perPage);
  const checks = await collectChecks(reader, locator, facts.subject.headSha!, perPage);
  const relatedChanges = await collectRelated(reader, locator, facts.subject.body);

  const revision: RevisionCheck = {
    initialHeadSha: facts.subject.headSha!,
    initialBaseSha: facts.subject.baseSha!,
    finalHeadSha: null,
    finalBaseSha: null,
    stable: null,
  };
  const revisionOmissions: string[] = [];
  let subject = facts.subject;
  let subjectPayload = reader.ref(first);
  const second = await reader.get(pullPath);
  const after = second.ok ? pullRequestFacts(second.body, locator) : undefined;
  if (!second.ok || !after) {
    revisionOmissions.push("revision: the pull request could not be re-read to confirm its head and base did not move");
    revision.failure = second.ok ? "malformed_response" : second.reason;
    if (files.coverage === "complete") files.coverage = "partial";
    if (checks.coverage === "complete") checks.coverage = "partial";
  } else {
    revision.finalHeadSha = after.subject.headSha!;
    revision.finalBaseSha = after.subject.baseSha!;
    revision.stable = after.subject.headSha === facts.subject.headSha
      && after.subject.baseSha === facts.subject.baseSha;
    if (!revision.stable) {
      revisionOmissions.push(
        `revision: the pull request moved during collection from head ${revision.initialHeadSha} and base ${revision.initialBaseSha} to head ${revision.finalHeadSha} and base ${revision.finalBaseSha}; files and checks describe the earlier revision`,
      );
      files.coverage = "unknown";
      checks.coverage = "unknown";
      subject = { ...facts.subject, baseSha: after.subject.baseSha!, headSha: after.subject.headSha! };
      subjectPayload = reader.ref(second);
    }
  }
  files.omissions.push(...revisionOmissions);
  checks.omissions.push(...revisionOmissions);

  const snapshot: ChangeSnapshot = {
    schemaVersion: "0.1.0",
    provider: "github",
    repository: facts.repository,
    subject,
    observedAt: options.observedAt,
    files: files.items.map((item) => item.value),
    checks: checks.items.map((item) => item.value),
    relatedChanges: relatedChanges.items.map((item) => item.value),
    coverage: {
      files: files.coverage,
      checks: checks.coverage,
      relatedChanges: relatedChanges.coverage,
      omissions: unique([...files.omissions, ...checks.omissions, ...relatedChanges.omissions]),
    },
  };

  return {
    status: "collected",
    snapshot: deepFreeze(snapshot),
    subject: { value: subject, payload: subjectPayload },
    collections: { files, checks, relatedChanges },
    revision,
    store,
  };
}

/** The GitHub adapter, as the conformance suite sees it. */
export const githubAdapter: ProviderAdapter = {
  provider: "github",
  collect: collectGitHubPullRequest,
};
