import { GitHubReader, nextPage, type GitHubTransport } from "./github.ts";
import { PayloadStore } from "./payload-store.ts";
import type { CoverageState, ProviderFailure } from "./types.ts";

const PER_PAGE = 100;

export interface PullRequestUpdate {
  number: number;
  updatedAt: string;
  repositoryId: string;
}

export interface PullRequestUpdates {
  items: PullRequestUpdate[];
  coverage: CoverageState;
  /** Set when a page could not be read. */
  failure?: ProviderFailure;
}

function updateOf(entry: unknown): PullRequestUpdate | undefined {
  const item = entry as {
    number?: unknown;
    updated_at?: unknown;
    base?: { repo?: { id?: unknown } | null } | null;
  } | null;
  const number = item?.number;
  const updatedAt = item?.updated_at;
  const repositoryId = item?.base?.repo?.id;
  if (
    !Number.isSafeInteger(number) || !Number.isSafeInteger(repositoryId)
    || typeof updatedAt !== "string" || Number.isNaN(Date.parse(updatedAt))
  ) {
    return undefined;
  }
  return { number: number as number, updatedAt, repositoryId: String(repositoryId) };
}

/**
 * Lists open pull requests updated at or after `since`, newest first. It stops
 * at the first older one, so a quiet repository costs one request.
 */
export async function listUpdatedPullRequests(
  transport: GitHubTransport,
  locator: { owner: string; repo: string },
  options: { since: string; maxPages: number },
): Promise<PullRequestUpdates> {
  const reader = new GitHubReader(transport, new PayloadStore());
  const since = Date.parse(options.since);
  const items: PullRequestUpdate[] = [];
  let dropped = false;
  for (let page = 1; page <= options.maxPages; page += 1) {
    const fetched = await reader.get(
      `/repos/${locator.owner}/${locator.repo}/pulls?state=open&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
    );
    const incomplete = page === 1 ? "unknown" : "partial";
    if (!fetched.ok) return { items, coverage: incomplete, failure: fetched.reason };
    if (!Array.isArray(fetched.body)) return { items, coverage: incomplete, failure: "malformed_response" };
    for (const entry of fetched.body) {
      const update = updateOf(entry);
      if (update === undefined) {
        dropped = true;
      } else if (Date.parse(update.updatedAt) < since) {
        return { items, coverage: dropped ? "partial" : "complete" };
      } else {
        items.push(update);
      }
    }
    const next = nextPage(fetched.response, page);
    if (next === "malformed") return { items, coverage: "partial", failure: "malformed_response" };
    if (next === undefined) return { items, coverage: dropped ? "partial" : "complete" };
  }
  return { items, coverage: "partial" };
}
