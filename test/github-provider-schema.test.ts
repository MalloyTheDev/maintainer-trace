import assert from "node:assert/strict";
import test from "node:test";
import { CassetteTransport } from "../src/providers/cassette.ts";
import { collectGitHubPullRequest } from "../src/providers/github.ts";
import { validateContract } from "../src/schema.ts";
import { loadGitHubCassettes } from "./support/cassettes.ts";

test("every snapshot the GitHub reader collects satisfies the change-snapshot contract", async () => {
  let collected = 0;
  for (const cassette of loadGitHubCassettes()) {
    const result = await collectGitHubPullRequest(
      new CassetteTransport(cassette),
      { owner: cassette.request.owner, repo: cassette.request.repo, number: cassette.request.number },
      {
        observedAt: cassette.request.observedAt,
        ...(cassette.request.perPage !== undefined ? { perPage: cassette.request.perPage } : {}),
      },
    );
    if (result.status !== "collected") continue;
    collected += 1;
    assert.deepEqual(await validateContract("change-snapshot", result.snapshot), [], cassette.name);
  }
  assert.ok(collected > 10);
});
