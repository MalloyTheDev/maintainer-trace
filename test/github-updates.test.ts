import assert from "node:assert/strict";
import test from "node:test";
import { CassetteTransport, type CassetteInteraction } from "../src/providers/cassette.ts";
import { listUpdatedPullRequests } from "../src/providers/github-updates.ts";
import { TransportError } from "../src/providers/github.ts";
import { updateEntry, updatesPage } from "./support/worker.ts";

const LOCATOR = { owner: "example", repo: "renderer" };
const SINCE = "2026-12-01T00:00:00.000Z";

async function list(interactions: CassetteInteraction[], maxPages = 10) {
  const transport = new CassetteTransport({ name: "updates", interactions });
  const result = await listUpdatedPullRequests(transport, LOCATOR, { since: SINCE, maxPages });
  assert.deepEqual(transport.unconsumed(), []);
  return result;
}

const numbers = (result: Awaited<ReturnType<typeof list>>) => result.items.map((item) => item.number);

test("updates are read across pages until the last one", async () => {
  const result = await list([
    updatesPage([updateEntry(3, "2026-12-01T03:00:00Z")], { next: 2 }),
    updatesPage([updateEntry(2, "2026-12-01T02:00:00Z")], { page: 2 }),
  ]);
  assert.deepEqual(result, {
    items: [
      { number: 3, updatedAt: "2026-12-01T03:00:00Z", repositoryId: "9001" },
      { number: 2, updatedAt: "2026-12-01T02:00:00Z", repositoryId: "9001" },
    ],
    coverage: "complete",
  });
});

test("a repository with no open pull requests is complete and empty", async () => {
  assert.deepEqual(await list([updatesPage([])]), { items: [], coverage: "complete" });
});

test("reading stops at the first older update, even when another page follows", async () => {
  const result = await list([
    updatesPage([
      updateEntry(5, "2026-12-01T00:00:01Z"),
      updateEntry(4, SINCE),
      updateEntry(3, "2026-11-30T23:59:59Z"),
      updateEntry(2, "2026-12-01T05:00:00Z"),
    ], { next: 2 }),
  ]);
  assert.deepEqual(numbers(result), [5, 4], "an update exactly at the start of the window is included");
  assert.equal(result.coverage, "complete");
});

test("reading stops at the page limit and says it is partial", async () => {
  const result = await list([
    updatesPage([updateEntry(3, "2026-12-01T03:00:00Z")], { next: 2 }),
    updatesPage([updateEntry(2, "2026-12-01T02:00:00Z")], { page: 2, next: 3 }),
  ], 2);
  assert.deepEqual(numbers(result), [3, 2]);
  assert.equal(result.coverage, "partial");
  assert.equal(result.failure, undefined);
});

test("an unusable Link header keeps what was read and reports a malformed response", async () => {
  const page = updatesPage([updateEntry(3, "2026-12-01T03:00:00Z")], { next: 7 });
  const result = await list([page]);
  assert.deepEqual(numbers(result), [3]);
  assert.equal(result.coverage, "partial");
  assert.equal(result.failure, "malformed_response");
});

test("malformed entries are left out and make the list partial", async () => {
  const good = updateEntry(9, "2026-12-01T03:00:00Z");
  const malformed = [
    null,
    "text",
    {},
    { ...good, number: "9" },
    { ...good, number: 1.5 },
    { ...good, updated_at: null },
    { ...good, updated_at: "recently" },
    { ...good, base: null },
    { ...good, base: { repo: null } },
    { ...good, base: { repo: { id: "9001" } } },
  ];
  for (const entry of malformed) {
    const label = JSON.stringify(entry);
    const atTheEnd = await list([updatesPage([entry, good])]);
    assert.deepEqual(numbers(atTheEnd), [9], label);
    assert.equal(atTheEnd.coverage, "partial", label);
    assert.equal(atTheEnd.failure, undefined, label);
  }
  const beforeAnOlderOne = await list([updatesPage([null, good, updateEntry(1, "2026-11-01T00:00:00Z")])]);
  assert.equal(beforeAnOlderOne.coverage, "partial");
});

test("a failure on the first page is unknown and on a later page is partial", async () => {
  const failures: [Partial<CassetteInteraction>, string][] = [
    [{ status: 403, body: { message: "Resource not accessible by integration" } }, "permission_denied"],
    [{ status: 500, body: {} }, "provider_error"],
    [{ status: 200, body: { message: "not a list" } }, "malformed_response"],
  ];
  const first = updatesPage([updateEntry(3, "2026-12-01T03:00:00Z")], { next: 2 });
  for (const [response, failure] of failures) {
    assert.deepEqual(await list([{ ...updatesPage([]), ...response }]), { items: [], coverage: "unknown", failure });
    const later = await list([first, { ...updatesPage([], { page: 2 }), ...response }]);
    assert.deepEqual(numbers(later), [3], failure);
    assert.equal(later.coverage, "partial", failure);
    assert.equal(later.failure, failure);
  }
  const unreachable = { get: () => Promise.reject(new TransportError("reset")) };
  assert.deepEqual(await listUpdatedPullRequests(unreachable, LOCATOR, { since: SINCE, maxPages: 1 }), {
    items: [],
    coverage: "unknown",
    failure: "provider_unreachable",
  });
});
