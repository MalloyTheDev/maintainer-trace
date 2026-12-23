import assert from "node:assert/strict";
import test from "node:test";
import { CassetteTransport, type CassetteInteraction } from "../src/providers/cassette.ts";
import {
  DEFAULT_POLICY_PATH,
  MAX_POLICY_BYTES,
  readGitHubBasePolicy,
  type PolicyResult,
} from "../src/providers/github-policy.ts";
import { TransportError } from "../src/providers/github.ts";
import { PayloadStore } from "../src/providers/payload-store.ts";
import { validateContract } from "../src/schema.ts";
import { BASE, POLICY_FILE, REPO_PATH, contentsBody, policyResponse } from "./support/worker.ts";

const LOCATOR = { owner: "example", repo: "renderer", path: DEFAULT_POLICY_PATH, baseSha: BASE };
/** Stands for text in the policy file that must never reach a problem message. */
const FILE_SENTINEL = "PRIVATE-POLICY-SENTINEL";

async function read(response: Partial<CassetteInteraction>, locator = LOCATOR): Promise<PolicyResult> {
  const transport = new CassetteTransport({ name: "policy", interactions: [policyResponse(response)] });
  const result = await readGitHubBasePolicy(transport, locator);
  assert.deepEqual(transport.unconsumed(), []);
  return result;
}

const file = (value: unknown): Partial<CassetteInteraction> => ({
  body: contentsBody(typeof value === "string" ? value : JSON.stringify(value)),
});

function edited(change: (policy: Record<string, any>) => void): Partial<CassetteInteraction> {
  const policy = JSON.parse(POLICY_FILE) as Record<string, any>;
  change(policy);
  return file(policy);
}

function problemOf(result: PolicyResult): string {
  assert.equal(result.status, "invalid");
  return result.status === "invalid" ? result.problem : "";
}

test("a policy file split into base64 lines loads and is bound to the base revision", async () => {
  const response = policyResponse();
  assert.ok((response.body as { content: string }).content.trim().includes("\n"), "the recording has line breaks");
  const result = await read({});
  assert.equal(result.status, "loaded");
  if (result.status !== "loaded") return;
  assert.deepEqual(result.policy, {
    ...JSON.parse(POLICY_FILE),
    source: { trustRoot: "base_branch", path: DEFAULT_POLICY_PATH, revision: BASE },
  });
  assert.deepEqual(await validateContract("maintainer-policy", result.policy), []);
});

test("a source inside the file is replaced by the revision that was read", async () => {
  const lying = await read(edited((policy) => {
    policy.source = { trustRoot: "head_branch", path: "elsewhere.json", revision: "f".repeat(40), extra: true };
  }));
  const missing = await read(edited((policy) => { delete policy.source; }));
  for (const result of [lying, missing]) {
    assert.equal(result.status, "loaded");
    if (result.status !== "loaded") continue;
    assert.deepEqual(result.policy.source, { trustRoot: "base_branch", path: DEFAULT_POLICY_PATH, revision: BASE });
  }
});

test("the request names the base revision and encodes each path segment", async () => {
  const requested: string[] = [];
  const transport = {
    get(path: string) {
      requested.push(path);
      return Promise.resolve({ status: 404, headers: {}, body: new TextEncoder().encode("{}") });
    },
  };
  await readGitHubBasePolicy(transport, LOCATOR);
  await readGitHubBasePolicy(transport, {
    ...LOCATOR,
    path: "policy files/50%?ref=evil#/ü.json",
    baseSha: "a".repeat(40),
  });
  assert.deepEqual(requested, [
    `${REPO_PATH}/contents/.maintainer-trace.json?ref=${BASE}`,
    `${REPO_PATH}/contents/policy%20files/50%25%3Fref%3Devil%23/%C3%BC.json?ref=${"a".repeat(40)}`,
  ]);
});

test("the policy response is kept in the caller's payload store", async () => {
  const store = new PayloadStore();
  const transport = new CassetteTransport({ name: "policy", interactions: [policyResponse()] });
  await readGitHubBasePolicy(transport, LOCATOR, store);
  const [digest] = store.digests();
  assert.deepEqual(store.locators(digest!), [`GET ${REPO_PATH}/contents/.maintainer-trace.json?ref=${BASE}`]);
});

test("a missing file is not found, and every other failure keeps its reason", async () => {
  assert.deepEqual(await read({ status: 404, body: { message: "Not Found" } }), { status: "not_found" });
  const failures: [Partial<CassetteInteraction>, string][] = [
    [{ status: 403, body: { message: "Resource not accessible by integration" } }, "permission_denied"],
    [{ status: 429, body: {} }, "rate_limited"],
    [{ status: 502, bodyText: "bad gateway" }, "provider_error"],
    [{ status: 200, bodyText: "not json" }, "malformed_response"],
  ];
  for (const [response, reason] of failures) {
    assert.deepEqual(await read(response), { status: "unavailable", reason }, reason);
  }
  const unreachable = { get: () => Promise.reject(new TransportError("reset")) };
  assert.deepEqual(await readGitHubBasePolicy(unreachable, LOCATOR), {
    status: "unavailable",
    reason: "provider_unreachable",
  });
});

test("a directory, a submodule, and a file without inline content are not readable files", async () => {
  const unreadable: [string, unknown][] = [
    ["directory", [{ type: "file", name: "a.json" }]],
    ["null", null],
    ["submodule", { ...contentsBody(POLICY_FILE), type: "submodule" }],
    ["over 1 MB", contentsBody("", { encoding: "none", content: "", size: 2_000_000 })],
    ["no content", { type: "file", encoding: "base64" }],
  ];
  for (const [label, body] of unreadable) {
    assert.equal(problemOf(await read({ body })), "the policy path is not a readable file", label);
  }
});

test("a file over the size limit is refused, and one at the limit is read", async () => {
  const padded = (bytes: number) => file(POLICY_FILE.trimEnd().padEnd(bytes, " "));
  assert.equal((await read(padded(MAX_POLICY_BYTES))).status, "loaded");
  assert.equal(problemOf(await read(padded(MAX_POLICY_BYTES + 1))), "the policy file is larger than 262144 bytes");
});

test("a file that is not a JSON object is refused without quoting it", async () => {
  assert.equal(problemOf(await read(file(`{"${FILE_SENTINEL}": `))), "the policy file is not JSON");
  assert.equal(problemOf(await read(file(""))), "the policy file is not JSON");
  for (const text of ["[]", "null", "3", `"${FILE_SENTINEL}"`]) {
    assert.equal(problemOf(await read(file(text))), "the policy file is not a JSON object", text);
  }
});

test("a schema problem names where the policy is wrong but never what the file says", async () => {
  const cases: [string, (policy: Record<string, any>) => void, RegExp][] = [
    ["value", (policy) => { policy.schemaVersion = FILE_SENTINEL; }, /const at \/schemaVersion/],
    ["type", (policy) => { policy.areas = FILE_SENTINEL; }, /type at \/areas/],
    ["repeated value", (policy) => {
      policy.priority.securityLabels = [FILE_SENTINEL, FILE_SENTINEL];
    }, /uniqueItems at \/priority\/securityLabels/],
    ["missing field", (policy) => { delete policy.areas; }, /required at \//],
    ["property name at the top", (policy) => { policy[FILE_SENTINEL] = 1; }, /additionalProperties at \//],
    ["property name inside a list", (policy) => {
      policy.areas[1][FILE_SENTINEL] = 1;
    }, /additionalProperties at \/areas\/1/],
  ];
  for (const [label, change, expected] of cases) {
    const problem = problemOf(await read(edited(change)));
    assert.match(problem, /^the policy does not match its schema: /, label);
    assert.match(problem, expected, label);
    assert.ok(!problem.includes(FILE_SENTINEL), `${label}: ${problem}`);
  }
});

test("a schema problem lists at most five places", async () => {
  const problem = problemOf(await read(edited((policy) => {
    policy.areas = Array.from({ length: 50 }, () => ({}));
  })));
  assert.equal(problem.split(", ").length, 5);
});
