import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { evaluate } from "../src/engine.ts";
import type { ChangeSnapshot, CheckRecord, MaintainerPolicy } from "../src/model.ts";
import { CassetteTransport, type CassetteInteraction } from "../src/providers/cassette.ts";
import { runCassette } from "../src/providers/conformance.ts";
import {
  GITHUB_FILE_LIST_LIMIT,
  MAX_RELATED_REFERENCES,
  TransportError,
  checkRunState,
  classifyFailure,
  collectGitHubPullRequest,
  commitStatusState,
  findIssueReferences,
  githubAdapter,
  splitCheckName,
} from "../src/providers/github.ts";
import { PayloadStore } from "../src/providers/payload-store.ts";
import { loadGitHubCassette, loadGitHubCassettes } from "./support/cassettes.ts";

const PR = "/repos/example/renderer/pulls/42";
const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const STALE = "3".repeat(40);
const MOVED = "4".repeat(40);
const LOCATOR = { owner: "example", repo: "renderer", number: 42 };
const OBSERVED_AT = "2026-06-01T12:00:00Z";

async function policy(): Promise<MaintainerPolicy> {
  const value = JSON.parse(
    await readFile(new URL("../examples/policy.json", import.meta.url), "utf8"),
  ) as MaintainerPolicy;
  return { ...value, source: { ...value.source, revision: BASE } };
}

async function collected(name: string) {
  const cassette = loadGitHubCassette(name);
  const result = await collectGitHubPullRequest(
    new CassetteTransport(cassette),
    LOCATOR,
    { observedAt: OBSERVED_AT, ...(cassette.request.perPage ? { perPage: cassette.request.perPage } : {}) },
  );
  assert.equal(result.status, "collected");
  return result;
}

/** Builds a cassette from the recorded pull request with different list responses. */
function withLists(
  name: string,
  lists: CassetteInteraction[],
  pullRequest: Record<string, unknown> = {},
): CassetteTransport {
  const base = loadGitHubCassette("empty-and-complete");
  const pull = { ...(base.interactions[0]!.body as Record<string, unknown>), ...pullRequest };
  return new CassetteTransport({
    name,
    interactions: [
      { path: PR, status: 200, body: pull },
      ...lists,
      { path: PR, status: 200, body: pull },
    ],
  });
}

const emptyFiles: CassetteInteraction = { path: `${PR}/files?per_page=100&page=1`, status: 200, body: [] };
const emptyRuns = (perPage = 100): CassetteInteraction => ({
  path: `/repos/example/renderer/commits/${HEAD}/check-runs?filter=latest&per_page=${perPage}&page=1`,
  status: 200,
  body: { total_count: 0, check_runs: [] },
});
const emptyStatuses = (perPage = 100): CassetteInteraction => ({
  path: `/repos/example/renderer/commits/${HEAD}/status?per_page=${perPage}&page=1`,
  status: 200,
  body: { state: "pending", total_count: 0, statuses: [] },
});

for (const cassette of loadGitHubCassettes()) {
  test(`GitHub conformance: ${cassette.name}`, async () => {
    const result = await runCassette(githubAdapter, cassette);
    assert.deepEqual(result.problems, []);
    assert.equal(result.passed, true);
  });
}

test("a stale green check never counts as a pass in an evaluation", async () => {
  const result = await collected("current-and-stale-checks");
  const trace = evaluate(result.snapshot, await policy(), OBSERVED_AT);
  const finding = (title: string) => trace.findings.find((item) => item.title === title);
  assert.equal(finding("linux checks")?.outcome, "pass");
  assert.equal(finding("windows checks")?.outcome, "unknown");
  assert.equal(finding("macos checks")?.outcome, "unknown");
  assert.ok(trace.limitations.some((item) => item.includes("Stale check evidence for test (windows)")));
});

test("a passing check cannot hide a failing or unfinished one with the same name on the same head", async () => {
  const result = await collected("current-and-stale-checks");
  const linux = result.snapshot.checks.find((check) => check.name === "test" && check.platform === "linux");
  assert.ok(linux);
  assert.equal(linux.state, "pass");
  const evaluated = async (extra: CheckRecord[], passFirst: boolean) => {
    const snapshot = structuredClone(result.snapshot) as ChangeSnapshot;
    const others = snapshot.checks.filter((check) => !(check.name === "test" && check.platform === "linux"));
    const passing = { ...linux };
    snapshot.checks = passFirst ? [passing, ...extra, ...others] : [...extra, passing, ...others];
    return evaluate(snapshot, await policy(), OBSERVED_AT);
  };
  for (const passFirst of [true, false]) {
    const failed = await evaluated([{ ...linux, state: "fail" }], passFirst);
    const finding = failed.findings.find((item) => item.title === "linux checks");
    assert.equal(finding?.outcome, "fail");
    assert.ok(failed.limitations.some((item) => item.includes("Conflicting check records for test (linux)")));
    const pending = await evaluated([{ ...linux, state: "pending" }], passFirst);
    assert.equal(pending.findings.find((item) => item.title === "linux checks")?.outcome, "unknown");
  }
  const stalePlusCurrent = await evaluated([{ ...linux, state: "fail", headSha: STALE }], true);
  assert.equal(stalePlusCurrent.findings.find((item) => item.title === "linux checks")?.outcome, "pass");
  const agreeing = await evaluated([{ ...linux }], true);
  assert.ok(!agreeing.limitations.some((item) => item.includes("Conflicting check records")));
});

test("checks from before a force-push are stale against the new head", async () => {
  const result = await collected("force-push-between-reads");
  assert.equal(result.snapshot.subject.headSha, MOVED);
  assert.deepEqual(result.revision, {
    initialHeadSha: HEAD,
    initialBaseSha: BASE,
    finalHeadSha: MOVED,
    finalBaseSha: BASE,
    stable: false,
  });
  const trace = evaluate(result.snapshot, await policy(), OBSERVED_AT);
  const linux = trace.findings.find((item) => item.title === "linux checks");
  assert.equal(linux?.outcome, "unknown");
  assert.match(linux?.summary ?? "", /different head SHA/);
});

test("a moved base is detected even when the head did not move", async () => {
  const otherBase = "6".repeat(40);
  const transport = new CassetteTransport({
    name: "moved-base",
    interactions: [
      ...loadGitHubCassette("empty-and-complete").interactions.slice(0, -1),
      {
        path: PR,
        status: 200,
        body: {
          ...(loadGitHubCassette("empty-and-complete").interactions[0]!.body as Record<string, unknown>),
          base: { ref: "main", sha: otherBase, repo: { id: 9001, full_name: "example/renderer", default_branch: "main" } },
        },
      },
    ],
  });
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.equal(result.snapshot.subject.baseSha, otherBase);
  assert.equal(result.snapshot.coverage.files, "unknown");
  assert.equal(result.revision.stable, false);
});

test("provider-specific fields stay reachable through payload references", async () => {
  const result = await collected("renamed-removed-and-copied-files");
  const pull = result.store.resolve(result.subject.payload) as Record<string, unknown>;
  assert.equal(pull.mergeable_state, "clean");
  const copied = result.collections.files.items[2]!;
  assert.equal(copied.value.status, "added");
  const raw = result.store.resolve(copied.payload) as Record<string, unknown>;
  assert.equal(raw.status, "copied");
  assert.equal(raw.blob_url, `https://github.invalid/example/renderer/blob/${HEAD}/renderer/vulkan/descriptor_cache.h`);
  assert.equal(copied.payload.locator, `GET ${PR}/files?per_page=100&page=1`);
  assert.equal(copied.payload.pointer, "/2");

  const checks = await collected("current-and-stale-checks");
  const stale = checks.collections.checks.items.at(-1)!;
  assert.equal(stale.value.headSha, STALE);
  assert.equal((checks.store.resolve(stale.payload) as { app: { slug: string } }).app.slug, "github-actions");
  const status = checks.collections.checks.items.find((item) => item.value.name === "license/cla")!;
  assert.equal(status.payload.pointer, "/statuses/0");
});

test("the stored bytes are exactly what the provider sent", async () => {
  const store = new PayloadStore();
  const text = '{"id":1,  "number":42}';
  const transport = new CassetteTransport({
    name: "raw-bytes",
    interactions: [{ path: PR, status: 200, bodyText: text }],
  });
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT, store });
  assert.equal(result.status, "unavailable");
  assert.equal(result.store, store);
  const [digest] = store.digests();
  assert.equal(Buffer.from(store.bytes(digest!)).toString("utf8"), text);
  assert.deepEqual(store.locators(digest!), [`GET ${PR}`]);
});

test("snapshots handed to analyzers cannot be changed", async () => {
  const result = await collected("current-and-stale-checks");
  assert.throws(() => {
    (result.snapshot.checks[0] as { state: string }).state = "fail";
  }, TypeError);
  assert.throws(() => {
    (result.snapshot.files as unknown[]).push({ path: "x", status: "added" });
  }, TypeError);
  assert.throws(() => {
    (result.snapshot.coverage as { checks: string }).checks = "complete";
  }, TypeError);
});

test("a Link header can only advance the page, never redirect the reader", async () => {
  const file = (filename: string) => ({ filename, status: "modified", additions: 1, deletions: 0 });
  const hostile = withLists(
    "hostile-link",
    [
      {
        path: `${PR}/files?per_page=1&page=1`,
        status: 200,
        headers: { Link: '<https://attacker.invalid/steal?per_page=1&page=2>; rel="next"' },
        body: [file("a.c")],
      },
      { path: `${PR}/files?per_page=1&page=2`, status: 200, body: [file("b.c")] },
      emptyRuns(1),
      emptyStatuses(1),
    ],
    { changed_files: 2 },
  );
  const result = await collectGitHubPullRequest(hostile, LOCATOR, { observedAt: OBSERVED_AT, perPage: 1 });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.deepEqual(result.snapshot.files.map((item) => item.path), ["a.c", "b.c"]);
  assert.equal(result.snapshot.coverage.files, "complete");
  assert.deepEqual(hostile.unconsumed(), []);

  for (const [label, link] of [
    ["skips ahead", '<https://api.github.invalid/x?page=9>; rel="next"'],
    ["is not a URL", '<not a url>; rel="next"'],
  ]) {
    const transport = withLists(
      `link-${label}`,
      [
        { path: `${PR}/files?per_page=1&page=1`, status: 200, headers: { link }, body: [file("a.c")] },
        emptyRuns(1),
        emptyStatuses(1),
      ],
      { changed_files: 2 },
    );
    const partial = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT, perPage: 1 });
    assert.equal(partial.status, "collected", label);
    if (partial.status !== "collected") continue;
    assert.equal(partial.snapshot.coverage.files, "partial", label);
    assert.ok(
      partial.snapshot.coverage.omissions.some((item) => item.includes("unusable Link header")),
      label,
    );
  }
});

test("list reading stops at its page bound and says so", async () => {
  const runsPage = (page: number): CassetteInteraction => ({
    path: `/repos/example/renderer/commits/${HEAD}/check-runs?filter=latest&per_page=1&page=${page}`,
    status: 200,
    headers: { link: `<https://api.github.invalid/x?per_page=1&page=${page + 1}>; rel="next"` },
    body: {
      total_count: 50,
      check_runs: [{ name: `job ${page}`, head_sha: HEAD, status: "completed", conclusion: "success" }],
    },
  });
  const transport = withLists("page-bound", [
    { path: `${PR}/files?per_page=1&page=1`, status: 200, body: [] },
    ...Array.from({ length: 10 }, (_, index) => runsPage(index + 1)),
    emptyStatuses(1),
  ]);
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT, perPage: 1 });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.equal(result.snapshot.checks.length, 10);
  assert.equal(result.snapshot.coverage.checks, "partial");
  assert.ok(result.snapshot.coverage.omissions.includes("checks: stopped after 10 pages"));
});

test("check runs and statuses fewer than their reported totals are partial", async () => {
  const transport = withLists("short-checks", [
    emptyFiles,
    {
      path: `/repos/example/renderer/commits/${HEAD}/check-runs?filter=latest&per_page=100&page=1`,
      status: 200,
      body: {
        total_count: 3,
        check_runs: [
          { name: "build", head_sha: HEAD, status: "completed", conclusion: "failure" },
          { name: "", head_sha: HEAD },
          { name: "no sha" },
        ],
      },
    },
    {
      path: `/repos/example/renderer/commits/${HEAD}/status?per_page=100&page=1`,
      status: 200,
      body: { total_count: 2, statuses: [{ state: "success" }] },
    },
  ]);
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.deepEqual(result.snapshot.checks, [{ name: "build", state: "fail", headSha: HEAD }]);
  assert.equal(result.snapshot.coverage.checks, "partial");
  assert.deepEqual(result.collections.checks.omissions, [
    "checks: a check run without a name or head SHA was left out",
    "checks: a check run without a name or head SHA was left out",
    "checks: collected 1 of 3 check runs",
    "checks (commit statuses): a status without a context was left out",
    "checks (commit statuses): collected 0 of 2 statuses",
  ]);
});

test("pages with an unexpected shape are not read as empty", async () => {
  const transport = withLists("odd-pages", [
    { path: `${PR}/files?per_page=100&page=1`, status: 200, body: { files: [] } },
    {
      path: `/repos/example/renderer/commits/${HEAD}/check-runs?filter=latest&per_page=100&page=1`,
      status: 200,
      body: [],
    },
    {
      path: `/repos/example/renderer/commits/${HEAD}/status?per_page=100&page=1`,
      status: 200,
      bodyText: "not json",
    },
  ]);
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.equal(result.snapshot.coverage.files, "unknown");
  assert.equal(result.snapshot.coverage.checks, "unknown");
  assert.ok(result.snapshot.coverage.omissions.includes("files: page 1 had an unexpected shape"));
  assert.ok(
    result.snapshot.coverage.omissions.includes(
      "checks (commit statuses): page 1 unavailable, malformed response (response body is not JSON)",
    ),
  );
});

test("files that cannot be normalized are named and left out", async () => {
  const transport = withLists(
    "odd-files",
    [
      {
        path: `${PR}/files?per_page=100&page=1`,
        status: 200,
        body: ["text", { status: "added" }, { filename: "x.c" }, { filename: "y.c", status: "modified", additions: -1 }],
      },
      emptyRuns(),
      emptyStatuses(),
    ],
    { changed_files: 4 },
  );
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.deepEqual(result.snapshot.files, [{ path: "y.c", status: "modified" }]);
  assert.equal(result.snapshot.coverage.files, "partial");
  assert.deepEqual(result.collections.files.omissions, [
    "files: an entry was not an object; it was left out",
    "files: an entry had no filename; it was left out",
    'files: x.c has unrecognized status null; it was left out',
  ]);
});

test("related references stop at their bound and skip malformed issues", async () => {
  const numbers = Array.from({ length: MAX_RELATED_REFERENCES + 3 }, (_, index) => index + 100);
  const issue = (number: number): CassetteInteraction => ({
    path: `/repos/example/renderer/issues/${number}`,
    status: 200,
    body: number === 100
      ? { id: 1, number: 999, title: "Wrong number", state: "open", html_url: "https://github.invalid/i/999" }
      : { id: number, number, title: `Issue ${number}`, state: "open", html_url: `https://github.invalid/i/${number}` },
  });
  const transport = withLists(
    "many-references",
    [emptyFiles, emptyRuns(), emptyStatuses(), ...numbers.slice(0, MAX_RELATED_REFERENCES).map(issue)],
    { body: numbers.map((number) => `#${number}`).join(" ") + " #100" },
  );
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.equal(result.snapshot.relatedChanges.length, MAX_RELATED_REFERENCES - 1);
  assert.equal(result.snapshot.coverage.relatedChanges, "partial");
  assert.deepEqual(result.collections.relatedChanges.omissions, [
    "relatedChanges: #100 had an unexpected shape",
    `relatedChanges: references after the first ${MAX_RELATED_REFERENCES} were not collected`,
  ]);
});

test("a pull request with no description and a deleted author still collects", async () => {
  const transport = withLists("ghost", [emptyFiles, emptyRuns(), emptyStatuses()], {
    body: null,
    user: null,
    labels: [{ name: "a" }, { name: "a" }, { nope: true }],
  });
  const result = await collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "collected");
  if (result.status !== "collected") return;
  assert.equal(result.snapshot.subject.author, "ghost");
  assert.equal(result.snapshot.subject.body, undefined);
  assert.deepEqual(result.snapshot.subject.labels, ["a"]);
});

test("collection refuses unsafe or invalid requests before any network call", async () => {
  const transport = new CassetteTransport({ name: "unused", interactions: [] });
  const options = { observedAt: OBSERVED_AT };
  await assert.rejects(collectGitHubPullRequest(transport, { ...LOCATOR, owner: "../etc" }, options), /GitHub names/);
  await assert.rejects(collectGitHubPullRequest(transport, { ...LOCATOR, repo: "a/b" }, options), /GitHub names/);
  await assert.rejects(collectGitHubPullRequest(transport, { ...LOCATOR, owner: ".." }, options), /GitHub names/);
  await assert.rejects(collectGitHubPullRequest(transport, { ...LOCATOR, repo: "." }, options), /GitHub names/);
  await assert.rejects(collectGitHubPullRequest(transport, { ...LOCATOR, number: 0 }, options), /positive integer/);
  await assert.rejects(collectGitHubPullRequest(transport, LOCATOR, { observedAt: "yesterday" }), /RFC 3339/);
  await assert.rejects(
    collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT, perPage: 101 }),
    /perPage/,
  );
  assert.deepEqual(transport.unconsumed(), []);
});

test("transport faults other than a lost connection are not swallowed", async () => {
  const transport = { get: () => Promise.reject(new RangeError("bug in transport")) };
  await assert.rejects(collectGitHubPullRequest(transport, LOCATOR, { observedAt: OBSERVED_AT }), RangeError);
  const unreachable = { get: () => Promise.reject(new TransportError("reset")) };
  const result = await collectGitHubPullRequest(unreachable, LOCATOR, { observedAt: OBSERVED_AT });
  assert.equal(result.status, "unavailable");
});

test("check names split into a name and platform only on one trailing group", () => {
  assert.deepEqual(splitCheckName("test (linux)"), { name: "test", platform: "linux" });
  assert.deepEqual(splitCheckName("test (Windows )"), { name: "test", platform: "windows" });
  assert.deepEqual(splitCheckName("build"), { name: "build" });
  assert.deepEqual(splitCheckName("build (a) (b)"), { name: "build (a)", platform: "b" });
  assert.deepEqual(splitCheckName("(linux)"), { name: "(linux)" });
});

test("only a completed success is a passing check run", () => {
  assert.equal(checkRunState("completed", "success"), "pass");
  for (const conclusion of ["failure", "timed_out", "action_required", "startup_failure"]) {
    assert.equal(checkRunState("completed", conclusion), "fail");
  }
  assert.equal(checkRunState("completed", "cancelled"), "cancelled");
  for (const conclusion of ["neutral", "skipped", "stale", null, "something_new"]) {
    assert.equal(checkRunState("completed", conclusion), "unknown");
  }
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    assert.equal(checkRunState(status, "success"), "pending");
  }
  assert.equal(commitStatusState("success"), "pass");
  assert.equal(commitStatusState("failure"), "fail");
  assert.equal(commitStatusState("error"), "fail");
  assert.equal(commitStatusState("pending"), "pending");
  assert.equal(commitStatusState("other"), "unknown");
});

test("HTTP failures map to reasons without guessing", () => {
  const response = (status: number, headers: Record<string, string> = {}) => ({
    status,
    headers,
    body: new Uint8Array(),
  });
  assert.equal(classifyFailure(response(401), {}), "unauthenticated");
  assert.equal(classifyFailure(response(429), {}), "rate_limited");
  assert.equal(classifyFailure(response(403, { "X-RateLimit-Remaining": "0" }), {}), "rate_limited");
  assert.equal(
    classifyFailure(response(403), { message: "You have exceeded a secondary rate limit." }),
    "rate_limited",
  );
  assert.equal(classifyFailure(response(403), { message: "This installation has been suspended" }), "installation_suspended");
  assert.equal(classifyFailure(response(403), "not an object"), "permission_denied");
  assert.equal(classifyFailure(response(404), {}), "not_found_or_no_access");
  assert.equal(classifyFailure(response(410), {}), "not_found_or_no_access");
  assert.equal(classifyFailure(response(500), {}), "provider_error");
  assert.equal(classifyFailure(response(408), {}), "provider_error");
  assert.equal(classifyFailure(response(302), {}), "request_refused");
  assert.equal(classifyFailure(response(422), {}), "request_refused");
});

test("issue references ignore code, URLs, and repeats", () => {
  const text = [
    "Fixes #12 and #12 again, refs Example/Renderer#3 and example/renderer#3.",
    "Not refs: abc#4, https://x.invalid/a#5, ##6, `#7`, issue-#8.",
    "```",
    "#9",
    "```",
    "~~~",
    "#10",
    "~~~",
    "Unclosed ``` #11",
  ].join("\n");
  assert.deepEqual(findIssueReferences(text), [
    { number: 12, text: "#12" },
    { owner: "Example", repo: "Renderer", number: 3, text: "Example/Renderer#3" },
  ]);
  assert.deepEqual(findIssueReferences("#0 #01 #12345678901"), []);
  assert.equal(GITHUB_FILE_LIST_LIMIT, 3000);
});
