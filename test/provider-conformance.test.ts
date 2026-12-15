import assert from "node:assert/strict";
import test from "node:test";
import { CassetteMismatch, CassetteTransport, parseCassette } from "../src/providers/cassette.ts";
import {
  CONFORMANCE_REQUIREMENTS,
  REQUIREMENT_IDS,
  advertisedProviders,
  assessProvider,
  runConformance,
} from "../src/providers/conformance.ts";
import { githubAdapter } from "../src/providers/github.ts";
import { PayloadStore } from "../src/providers/payload-store.ts";
import type { ProviderAdapter, ProviderCollectionResult } from "../src/providers/types.ts";
import { loadGitHubCassette, loadGitHubCassettes } from "./support/cassettes.ts";

const LIVE = { verifiedAt: "2026-06-02T09:00:00Z", forgeVersion: "github.com", reviewer: "maintainer" };

/** Wraps the GitHub adapter and changes its result, to prove the suite catches the change. */
function tampered(
  change: (result: Extract<ProviderCollectionResult, { status: "collected" }>) => ProviderCollectionResult,
): ProviderAdapter {
  return {
    provider: "github",
    async collect(transport, locator, options) {
      const result = await githubAdapter.collect(transport, locator, options);
      return result.status === "collected" ? change(result) : result;
    },
  };
}

function thaw<T>(value: T): T {
  return structuredClone(value);
}

test("every conformance requirement is exercised by at least one GitHub cassette", () => {
  const cassettes = loadGitHubCassettes();
  for (const requirement of CONFORMANCE_REQUIREMENTS) {
    assert.ok(
      cassettes.some((cassette) => cassette.requirements.includes(requirement.id)),
      `${requirement.id} has no cassette`,
    );
  }
  assert.equal(REQUIREMENT_IDS.size, CONFORMANCE_REQUIREMENTS.length);
});

test("cassettes never record traffic to a host", () => {
  for (const cassette of loadGitHubCassettes()) {
    for (const interaction of cassette.interactions) {
      assert.match(interaction.path, /^\/repos\/example\/renderer\//, cassette.name);
    }
  }
});

test("GitHub is fixture-conformant but not supported until verified live", async () => {
  const assessment = await assessProvider({ provider: "github", adapter: githubAdapter, cassettes: loadGitHubCassettes() });
  assert.equal(assessment.level, "fixture-conformant");
  assert.deepEqual(assessment.reasons, ["no live verification is recorded"]);
  assert.ok(Object.values(assessment.report!.requirements).every((state) => state === "passed"));

  const verified = await assessProvider({
    provider: "github",
    adapter: githubAdapter,
    cassettes: loadGitHubCassettes(),
    liveVerification: LIVE,
  });
  assert.equal(verified.level, "supported");
  assert.deepEqual(advertisedProviders([assessment]), []);
  assert.deepEqual(advertisedProviders([verified]), ["github"]);

  const badRecord = await assessProvider({
    provider: "github",
    adapter: githubAdapter,
    cassettes: loadGitHubCassettes(),
    liveVerification: { ...LIVE, verifiedAt: "soon" },
  });
  assert.equal(badRecord.level, "fixture-conformant");
});

test("GitLab and Forgejo cannot be advertised by implementing the interface", async () => {
  const none = await assessProvider({ provider: "gitlab", cassettes: [] });
  assert.equal(none.level, "unsupported");

  const stub: ProviderAdapter = {
    provider: "forgejo",
    collect: () => Promise.reject(new Error("not implemented")),
  };
  const noFixtures = await assessProvider({ provider: "forgejo", adapter: stub, cassettes: [], liveVerification: LIVE });
  assert.equal(noFixtures.level, "experimental");
  assert.ok(noFixtures.reasons.every((reason) => reason.endsWith("is missing")));
  assert.equal(noFixtures.reasons.length, CONFORMANCE_REQUIREMENTS.length);

  // Borrowing another provider's fixtures and code still fails: the snapshot names the wrong provider.
  const borrowed: ProviderAdapter = { provider: "gitlab", collect: githubAdapter.collect };
  const copied = await assessProvider({
    provider: "gitlab",
    adapter: borrowed,
    cassettes: loadGitHubCassettes(),
    liveVerification: LIVE,
  });
  assert.equal(copied.level, "experimental");
  assert.ok(copied.report!.cassettes.some((item) => item.problems.includes("snapshot provider is github, not gitlab")));

  const mislabeled = await assessProvider({ provider: "gitlab", adapter: githubAdapter, cassettes: loadGitHubCassettes() });
  assert.equal(mislabeled.level, "unsupported");

  assert.deepEqual(advertisedProviders([none, noFixtures, copied, mislabeled]), []);
});

test("an adapter that hides gaps fails conformance", async () => {
  const silent = tampered((result) => {
    const copy = thaw(result);
    for (const key of ["files", "checks", "relatedChanges"] as const) copy.collections[key].omissions = [];
    copy.snapshot.coverage.omissions = [];
    return { ...copy, snapshot: Object.freeze(copy.snapshot), store: result.store };
  });
  const report = await runConformance(silent, loadGitHubCassettes());
  assert.equal(report.requirements["truncated-or-interrupted-files"], "failed");
  assert.equal(report.requirements["complete-empty-vs-unknown"], "failed");
  assert.equal(report.requirements["multi-page-files"], "failed", "a thawed snapshot is not immutable");
});

test("an adapter that rebinds stale checks to the current head fails conformance", async () => {
  const rebinding = tampered((result) => {
    const copy = thaw(result);
    for (const item of copy.collections.checks.items) item.value.headSha = copy.snapshot.subject.headSha!;
    copy.snapshot.checks = copy.collections.checks.items.map((item) => item.value);
    return { ...copy, store: result.store };
  });
  const report = await runConformance(rebinding, [loadGitHubCassette("current-and-stale-checks")]);
  assert.equal(report.requirements["current-and-stale-checks"], "failed");
});

test("the suite flags broken payload references and stale-first ordering", async () => {
  const broken = tampered((result) => {
    const copy = thaw(result);
    copy.collections.checks.items[0]!.payload.pointer = "/nowhere";
    copy.collections.files.items[0]!.payload.pointer = "/0/filename";
    copy.snapshot.checks.reverse();
    copy.collections.checks.items.reverse();
    // The stale Windows run now claims to be the Linux run and sits first.
    copy.snapshot.checks[0]!.platform = "linux";
    copy.snapshot.coverage.files = "unknown";
    return { ...copy, store: result.store };
  });
  const [result] = (await runConformance(broken, [loadGitHubCassette("current-and-stale-checks")])).cassettes;
  assert.equal(result!.passed, false);
  const problems = result!.problems.join("\n");
  assert.match(problems, /does not resolve/);
  assert.match(problems, /does not point at a provider object/);
  assert.match(problems, /stale check test is listed before a current one/);
  assert.match(problems, /files coverage differs between the collection and the snapshot/);
  assert.match(problems, /not immutable/);
});

test("the suite flags snapshots that drop items, omissions, or revision binding", async () => {
  const sloppy = tampered((result) => {
    const copy = thaw(result);
    copy.snapshot.files = [];
    copy.snapshot.coverage.omissions = [];
    copy.collections.checks.coverage = "partial";
    copy.snapshot.coverage.checks = "partial";
    delete copy.snapshot.subject.baseSha;
    return { ...copy, store: result.store };
  });
  const [result] = (await runConformance(sloppy, [loadGitHubCassette("interrupted-file-pages")])).cassettes;
  const problems = result!.problems.join("\n");
  assert.match(problems, /files in the snapshot differ from the collected items/);
  assert.match(problems, /files omission is missing from the snapshot/);
  assert.match(problems, /checks is partial but names no omission/);
  assert.match(problems, /not bound to a head and base SHA/);
});

test("the suite reports unexpected requests, unused recordings, and wrong outcomes", async () => {
  const extra = loadGitHubCassette("multi-page-files");
  extra.interactions.splice(1, 1);
  const [unexpected] = (await runConformance(githubAdapter, [extra])).cassettes;
  assert.match(unexpected!.problems[0]!, /adapter threw: multi-page-files: expected GET .*page=2, got GET .*page=1/);

  const unused = loadGitHubCassette("unreachable");
  unused.interactions.push({ path: "/repos/example/renderer/pulls/42", status: 200, body: {} });
  const [left] = (await runConformance(githubAdapter, [unused])).cassettes;
  assert.deepEqual(left!.problems, ["recorded requests were never made: /repos/example/renderer/pulls/42"]);

  const wrong = loadGitHubCassette("rate-limited");
  wrong.expect = { status: "unavailable", reason: "permission_denied", omissions: ["teapot"], noOmissions: true };
  const [mismatch] = (await runConformance(githubAdapter, [wrong])).cassettes;
  assert.deepEqual(mismatch!.problems, [
    "expected reason permission_denied, got rate_limited",
    'no omission mentions "teapot"',
    'expected no omissions, got ["pull request: rate limited (HTTP 403)"]',
  ]);

  const status = loadGitHubCassette("rate-limited");
  status.expect = { status: "collected" };
  assert.deepEqual((await runConformance(githubAdapter, [status])).cassettes[0]!.problems, [
    "expected collected, got unavailable",
  ]);

  const revision = loadGitHubCassette("force-push-between-reads");
  revision.expect = {
    ...revision.expect,
    subject: { headSha: "a".repeat(40), baseSha: "b".repeat(40) },
    revisionStable: true,
  };
  const [moved] = (await runConformance(githubAdapter, [revision])).cassettes;
  assert.equal(moved!.problems.length, 3);

  const silentUnavailable: ProviderAdapter = {
    provider: "github",
    collect: () => Promise.resolve({ status: "unavailable", reason: "unauthenticated", omissions: [], store: new PayloadStore() }),
  };
  const [quiet] = (await runConformance(silentUnavailable, [loadGitHubCassette("unauthenticated")])).cassettes;
  assert.ok(quiet!.problems.includes("an unavailable result must say what was not collected"));
});

test("the replay transport refuses unrecorded and out-of-order requests", async () => {
  const transport = new CassetteTransport({
    name: "strict",
    interactions: [{ path: "/a", status: 200, body: {} }],
  });
  await assert.rejects(transport.get("/b"), CassetteMismatch);
  assert.deepEqual(transport.unconsumed(), ["/a"]);
  const response = await transport.get("/a");
  assert.equal(response.status, 200);
  await assert.rejects(transport.get("/a"), /unrecorded request GET \/a/);
});

test("cassettes are validated before they are used", () => {
  const valid = {
    description: "x",
    requirements: ["multi-page-files"],
    request: { owner: "o", repo: "r", number: 1, observedAt: "2026-06-01T12:00:00Z" },
    interactions: [{ path: "/repos/o/r/pulls/1", status: 200, body: {} }],
    expect: { status: "collected", coverage: { files: "complete" } },
  };
  assert.equal(parseCassette("ok", valid, REQUIREMENT_IDS).name, "ok");
  const broken: [string, unknown][] = [
    ["must be an object", []],
    ["needs a description", { ...valid, description: "" }],
    ["needs at least one requirement", { ...valid, requirements: [] }],
    ["unknown requirement", { ...valid, requirements: ["made-up"] }],
    ["request needs", { ...valid, request: { owner: "o" } }],
    ["needs interactions", { ...valid, interactions: [] }],
    ["must be an object", { ...valid, interactions: ["x"] }],
    ["must be an API path", { ...valid, interactions: [{ path: "https://api.github.com/x", status: 200, body: {} }] }],
    ["must be an API path", { ...valid, interactions: [{ path: "//evil.invalid/x", status: 200, body: {} }] }],
    ["must be \"unreachable\"", { ...valid, interactions: [{ path: "/x", error: "timeout" }] }],
    ["needs an HTTP status", { ...valid, interactions: [{ path: "/x", status: 99, body: {} }] }],
    ["exactly one of body or bodyText", { ...valid, interactions: [{ path: "/x", status: 200 }] }],
    ["bodyText must be text", { ...valid, interactions: [{ path: "/x", status: 200, bodyText: 3 }] }],
    ["headers must map", { ...valid, interactions: [{ path: "/x", status: 200, body: {}, headers: { a: 1 } }] }],
    ["expect.status", { ...valid, expect: { status: "maybe" } }],
    ["expect.coverage must be an object", { ...valid, expect: { status: "collected", coverage: [] } }],
    ["not a coverage state", { ...valid, expect: { status: "collected", coverage: { files: "most" } } }],
    ["not a coverage state", { ...valid, expect: { status: "collected", coverage: { signals: "complete" } } }],
  ];
  for (const [message, value] of broken) {
    assert.throws(() => parseCassette("bad", value, REQUIREMENT_IDS), new RegExp(message.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")));
  }
});
