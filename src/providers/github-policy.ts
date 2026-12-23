import type { MaintainerPolicy } from "../model.ts";
import { validateContract } from "../schema.ts";
import { GitHubReader, type GitHubTransport } from "./github.ts";
import { PayloadStore } from "./payload-store.ts";
import type { ProviderFailure } from "./types.ts";

export const DEFAULT_POLICY_PATH = ".maintainer-trace.json";

/** A policy is a short, hand-written file. Anything larger is refused unread. */
export const MAX_POLICY_BYTES = 256 * 1024;

export interface PolicyLocator {
  owner: string;
  repo: string;
  path: string;
  /** The pull request's exact base revision. Never a branch name or the head. */
  baseSha: string;
}

export type PolicyResult =
  | { status: "loaded"; policy: MaintainerPolicy }
  | { status: "not_found" }
  /** `problem` names schema paths and keywords, never file content. */
  | { status: "invalid"; problem: string }
  | { status: "unavailable"; reason: ProviderFailure };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reads the repository's policy from the base revision (ADR 0004).
 *
 * A committed file cannot know the commit that contains it, so `source` is
 * always set here from the revision that was read. A `source` inside the file
 * is replaced, which keeps the file from claiming another trust root.
 *
 * GitHub answers 404 both for a file that does not exist and for one the
 * credential may not read, so "not_found" does not prove the file is absent.
 */
export async function readGitHubBasePolicy(
  transport: GitHubTransport,
  locator: PolicyLocator,
  store: PayloadStore = new PayloadStore(),
): Promise<PolicyResult> {
  const path = locator.path.split("/").map(encodeURIComponent).join("/");
  const fetched = await new GitHubReader(transport, store)
    .get(`/repos/${locator.owner}/${locator.repo}/contents/${path}?ref=${locator.baseSha}`);
  if (!fetched.ok) {
    return fetched.reason === "not_found_or_no_access"
      ? { status: "not_found" }
      : { status: "unavailable", reason: fetched.reason };
  }

  const file = fetched.body;
  // A directory is an array. A file over 1 MB has no base64 content.
  if (!isRecord(file) || file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
    return { status: "invalid", problem: "the policy path is not a readable file" };
  }
  const bytes = Buffer.from(file.content, "base64");
  if (bytes.byteLength > MAX_POLICY_BYTES) {
    return { status: "invalid", problem: `the policy file is larger than ${MAX_POLICY_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { status: "invalid", problem: "the policy file is not JSON" };
  }
  if (!isRecord(parsed)) return { status: "invalid", problem: "the policy file is not a JSON object" };

  const policy = {
    ...parsed,
    source: { trustRoot: "base_branch", path: locator.path, revision: locator.baseSha },
  };
  const violations = await validateContract("maintainer-policy", policy);
  if (violations.length > 0) {
    // A refused extra property is reported twice: once as "additionalProperties" at
    // the object that holds it, and once as "false" at a path ending in its name.
    // That name is file content, so only the first is kept.
    const places = [...new Set(violations
      .filter((item) => item.keyword !== "false")
      .map((item) => `${item.keyword} at ${item.instancePath || "/"}`))];
    return { status: "invalid", problem: `the policy does not match its schema: ${places.slice(0, 5).join(", ")}` };
  }
  return { status: "loaded", policy: policy as unknown as MaintainerPolicy };
}
