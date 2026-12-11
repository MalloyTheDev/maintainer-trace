import { isDeepStrictEqual } from "node:util";
import { CassetteTransport, type Cassette } from "./cassette.ts";
import type { ProviderAdapter, ProviderCollectionResult } from "./types.ts";

/**
 * Behaviors a forge adapter must prove against recorded provider traffic
 * before it can be called anything more than experimental.
 */
export const CONFORMANCE_REQUIREMENTS = [
  { id: "multi-page-files", summary: "Changed files spread over several pages are all collected." },
  {
    id: "truncated-or-interrupted-files",
    summary: "A file list that stops early or fails part way is partial, with the gap named.",
  },
  {
    id: "current-and-stale-checks",
    summary: "Checks keep the head SHA they ran on, so a check for an older head is never a pass.",
  },
  {
    id: "force-push-between-reads",
    summary: "A head or base that moves during collection binds the snapshot to the new revision and marks older evidence unknown.",
  },
  {
    id: "missing-permission",
    summary: "Missing read permission is reported as unavailable or unknown, never as an empty result.",
  },
  { id: "installation-suspended", summary: "A suspended installation is reported as its own failure." },
  {
    id: "provider-unavailable",
    summary: "Rate limits, unreachable hosts, and malformed responses are reported as unavailable.",
  },
  {
    id: "renamed-and-removed-files",
    summary: "Renamed, removed, and copied files keep their status and previous path; unknown statuses are not guessed.",
  },
  {
    id: "complete-empty-vs-unknown",
    summary: "A collection that is truly empty is complete, and one that could not be read is unknown.",
  },
  {
    id: "related-references",
    summary: "Referenced issues and pull requests are collected, and references that cannot be read are named.",
  },
] as const;

export type RequirementId = (typeof CONFORMANCE_REQUIREMENTS)[number]["id"];

export const REQUIREMENT_IDS: ReadonlySet<string> = new Set(CONFORMANCE_REQUIREMENTS.map((item) => item.id));

export interface CassetteResult {
  cassette: string;
  requirements: string[];
  passed: boolean;
  problems: string[];
}

export interface ConformanceReport {
  provider: ProviderAdapter["provider"];
  cassettes: CassetteResult[];
  requirements: Record<RequirementId, "passed" | "failed" | "missing">;
}

function deepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deepFrozen);
}

/** Checks that hold for every adapter on every cassette. */
function invariantProblems(adapter: ProviderAdapter, result: ProviderCollectionResult): string[] {
  const problems: string[] = [];
  if (result.status === "unavailable") {
    if (result.omissions.length === 0) problems.push("an unavailable result must say what was not collected");
    return problems;
  }
  const { snapshot, collections, store } = result;
  if (snapshot.provider !== adapter.provider) {
    problems.push(`snapshot provider is ${snapshot.provider}, not ${adapter.provider}`);
  }
  if (!deepFrozen(snapshot)) problems.push("the snapshot handed to analyzers is not immutable");
  if (!snapshot.subject.headSha || !snapshot.subject.baseSha) {
    problems.push("the snapshot is not bound to a head and base SHA");
  }
  const refs = [result.subject.payload];
  for (const key of ["files", "checks", "relatedChanges"] as const) {
    const collection = collections[key];
    if (collection.coverage !== snapshot.coverage[key]) {
      problems.push(`${key} coverage differs between the collection and the snapshot`);
    }
    if (collection.coverage !== "complete" && collection.omissions.length === 0) {
      problems.push(`${key} is ${collection.coverage} but names no omission`);
    }
    if (!isDeepStrictEqual(collection.items.map((item) => item.value), snapshot[key])) {
      problems.push(`${key} in the snapshot differ from the collected items`);
    }
    for (const omission of collection.omissions) {
      if (!snapshot.coverage.omissions.includes(omission)) {
        problems.push(`${key} omission is missing from the snapshot: ${omission}`);
      }
    }
    refs.push(...collection.items.map((item) => item.payload));
  }
  for (const ref of refs) {
    try {
      const raw = store.resolve(ref);
      if (raw === null || typeof raw !== "object") {
        problems.push(`payload reference ${ref.locator}${ref.pointer} does not point at a provider object`);
      }
    } catch (error) {
      problems.push(`payload reference does not resolve: ${(error as Error).message}`);
    }
  }
  // A stale record must never be chosen ahead of a current one with the same name.
  const staleSeen = new Set<string>();
  for (const check of snapshot.checks) {
    const key = `${check.name}\u0000${check.platform ?? ""}`;
    if (check.headSha !== snapshot.subject.headSha) staleSeen.add(key);
    else if (staleSeen.has(key)) problems.push(`stale check ${check.name} is listed before a current one`);
  }
  return problems;
}

function expectationProblems(cassette: Cassette, result: ProviderCollectionResult): string[] {
  const expect = cassette.expect;
  const problems: string[] = [];
  if (result.status !== expect.status) {
    return [`expected ${expect.status}, got ${result.status}`];
  }
  if (result.status === "unavailable") {
    if (expect.reason !== undefined && result.reason !== expect.reason) {
      problems.push(`expected reason ${expect.reason}, got ${result.reason}`);
    }
  }
  const omissions = result.status === "unavailable" ? result.omissions : result.snapshot.coverage.omissions;
  for (const wanted of expect.omissions ?? []) {
    if (!omissions.some((omission) => omission.includes(wanted))) {
      problems.push(`no omission mentions ${JSON.stringify(wanted)}`);
    }
  }
  if (expect.noOmissions && omissions.length > 0) {
    problems.push(`expected no omissions, got ${JSON.stringify(omissions)}`);
  }
  if (result.status === "collected") {
    const { snapshot, revision } = result;
    for (const [key, state] of Object.entries(expect.coverage ?? {})) {
      const actual = snapshot.coverage[key as "files" | "checks" | "relatedChanges"];
      if (actual !== state) problems.push(`expected ${key} coverage ${state}, got ${actual}`);
    }
    for (const key of ["files", "checks", "relatedChanges"] as const) {
      const wanted = expect[key];
      if (wanted !== undefined && !isDeepStrictEqual(snapshot[key], wanted)) {
        problems.push(`${key} differ: got ${JSON.stringify(snapshot[key])}`);
      }
    }
    if (expect.subject?.headSha !== undefined && snapshot.subject.headSha !== expect.subject.headSha) {
      problems.push(`expected head ${expect.subject.headSha}, got ${snapshot.subject.headSha}`);
    }
    if (expect.subject?.baseSha !== undefined && snapshot.subject.baseSha !== expect.subject.baseSha) {
      problems.push(`expected base ${expect.subject.baseSha}, got ${snapshot.subject.baseSha}`);
    }
    if (expect.revisionStable !== undefined && revision.stable !== expect.revisionStable) {
      problems.push(`expected revision stable ${expect.revisionStable}, got ${revision.stable}`);
    }
  }
  return problems;
}

/** Runs one cassette against an adapter with no live provider access. */
export async function runCassette(adapter: ProviderAdapter, cassette: Cassette): Promise<CassetteResult> {
  const transport = new CassetteTransport(cassette);
  const problems: string[] = [];
  try {
    const result = await adapter.collect(
      transport,
      { owner: cassette.request.owner, repo: cassette.request.repo, number: cassette.request.number },
      {
        observedAt: cassette.request.observedAt,
        ...(cassette.request.perPage !== undefined ? { perPage: cassette.request.perPage } : {}),
      },
    );
    problems.push(...invariantProblems(adapter, result), ...expectationProblems(cassette, result));
    const left = transport.unconsumed();
    if (left.length > 0) problems.push(`recorded requests were never made: ${left.join(", ")}`);
  } catch (error) {
    problems.push(`adapter threw: ${(error as Error).message}`);
  }
  return { cassette: cassette.name, requirements: [...cassette.requirements], passed: problems.length === 0, problems };
}

export async function runConformance(adapter: ProviderAdapter, cassettes: readonly Cassette[]): Promise<ConformanceReport> {
  const results: CassetteResult[] = [];
  for (const cassette of cassettes) results.push(await runCassette(adapter, cassette));
  const requirements = {} as ConformanceReport["requirements"];
  for (const { id } of CONFORMANCE_REQUIREMENTS) {
    const covering = results.filter((result) => result.requirements.includes(id));
    requirements[id] = covering.length === 0
      ? "missing"
      : covering.every((result) => result.passed)
      ? "passed"
      : "failed";
  }
  return { provider: adapter.provider, cassettes: results, requirements };
}

export type SupportLevel = "unsupported" | "experimental" | "fixture-conformant" | "supported";

/** A record that someone ran the adapter against a real forge and reviewed the result. */
export interface LiveVerification {
  verifiedAt: string;
  forgeVersion: string;
  reviewer: string;
}

export interface ProviderCandidate {
  provider: ProviderAdapter["provider"];
  adapter?: ProviderAdapter;
  cassettes: readonly Cassette[];
  liveVerification?: LiveVerification;
}

export interface ProviderAssessment {
  provider: ProviderAdapter["provider"];
  level: SupportLevel;
  reasons: string[];
  report?: ConformanceReport;
}

function validLiveVerification(record: LiveVerification | undefined): boolean {
  return record !== undefined
    && typeof record.verifiedAt === "string"
    && !Number.isNaN(Date.parse(record.verifiedAt))
    && typeof record.forgeVersion === "string" && record.forgeVersion.length > 0
    && typeof record.reviewer === "string" && record.reviewer.length > 0;
}

/**
 * Decides how far a provider can be trusted. Implementing the adapter
 * interface earns "experimental" at most. Passing every requirement against
 * recorded traffic earns "fixture-conformant". Only that plus a recorded live
 * verification earns "supported".
 */
export async function assessProvider(candidate: ProviderCandidate): Promise<ProviderAssessment> {
  if (!candidate.adapter) {
    return { provider: candidate.provider, level: "unsupported", reasons: ["no adapter is implemented"] };
  }
  if (candidate.adapter.provider !== candidate.provider) {
    return {
      provider: candidate.provider,
      level: "unsupported",
      reasons: [`the adapter reports itself as ${candidate.adapter.provider}`],
    };
  }
  const report = await runConformance(candidate.adapter, candidate.cassettes);
  const reasons = Object.entries(report.requirements)
    .filter(([, state]) => state !== "passed")
    .map(([id, state]) => `${id} is ${state}`);
  if (reasons.length > 0) {
    return { provider: candidate.provider, level: "experimental", reasons, report };
  }
  if (!validLiveVerification(candidate.liveVerification)) {
    return {
      provider: candidate.provider,
      level: "fixture-conformant",
      reasons: ["no live verification is recorded"],
      report,
    };
  }
  return { provider: candidate.provider, level: "supported", reasons: [], report };
}

/** The only providers that documentation or a CLI may call supported. */
export function advertisedProviders(assessments: readonly ProviderAssessment[]): string[] {
  return assessments.filter((item) => item.level === "supported").map((item) => item.provider).sort();
}
