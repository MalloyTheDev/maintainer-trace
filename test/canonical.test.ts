import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, hashCanonical } from "../src/canonical.ts";
import { EvidenceLedger } from "../src/evidence-ledger.ts";

test("canonical JSON sorts object keys recursively", () => {
  const left = { zebra: 1, alpha: { two: 2, one: 1 }, omitted: undefined };
  const right = { alpha: { one: 1, two: 2 }, zebra: 1 };

  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.equal(hashCanonical(left), hashCanonical(right));
});

test("evidence ledger de-duplicates identical content", () => {
  const ledger = new EvidenceLedger();
  const source = {
    provider: "fixture" as const,
    repository: "example/repo",
    locator: "checks/1",
    observedAt: "2026-09-02T00:00:00.000Z",
  };
  const first = ledger.add("check_run", "Linux passed", source, { state: "pass" });
  const second = ledger.add("check_run", "Linux passed", source, { state: "pass" });

  assert.equal(first, second);
  assert.equal(ledger.records().length, 1);
  assert.equal(ledger.has(first), true);
  assert.equal(ledger.has("ev-not-present"), false);
  assert.match(first, /^ev-[a-f0-9]{16}$/);
});
