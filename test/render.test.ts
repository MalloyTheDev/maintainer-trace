import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { evaluate } from "../src/engine.ts";
import type { ChangeSnapshot, MaintainerPolicy } from "../src/model.ts";
import { renderMarkdown, renderTerminal } from "../src/render.ts";

test("human renderers preserve evidence and limitation language", async () => {
  const snapshot = JSON.parse(await readFile(new URL("../examples/pr-4821.snapshot.json", import.meta.url), "utf8")) as ChangeSnapshot;
  const policy = JSON.parse(await readFile(new URL("../examples/policy.json", import.meta.url), "utf8")) as MaintainerPolicy;
  const trace = evaluate(snapshot, policy, "2026-09-02T01:00:00.000Z");

  const terminal = renderTerminal(trace);
  const markdown = renderMarkdown(trace);
  assert.match(terminal, /Priority: HIGH/);
  assert.match(terminal, /Evidence: ev-/);
  assert.match(terminal, /not a probability/i);
  assert.match(markdown, /not a merge recommendation/i);
  assert.match(markdown, new RegExp(trace.traceId));
});
