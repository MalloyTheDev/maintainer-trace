import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { deliveryKey } from "../src/ingress/journal.ts";
import {
  PREVIOUS_SECRET_ENV,
  REQUEST_TIMEOUT_MS,
  SECRET_ENV,
  WEBHOOK_PATH,
  createWebhookServer,
  parseServeArgs,
  startWebhookServer,
  webhookSecretsFromEnv,
} from "../src/ingress/server.ts";
import { CURRENT_SECRET, DELIVERY_A, delivery, fixtureBytes, harness } from "./support/webhooks.ts";

const opened = fixtureBytes("pull-request-opened.json");

function post(url: string, body: Uint8Array, headers: Record<string, string | undefined>): Promise<Response> {
  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) sent[name] = value;
  }
  return fetch(url, { method: "POST", headers: sent, body });
}

test("a signed delivery over HTTP is acknowledged with 2XX well inside ten seconds", async () => {
  const { ingress, journal } = harness();
  const running = await startWebhookServer({
    ingress,
    now: () => new Date("2026-12-01T10:00:01.000Z"),
  });
  try {
    const signed = delivery(opened);
    const started = performance.now();
    const response = await post(running.url, opened, signed.headers);
    const elapsed = performance.now() - started;

    assert.equal(response.status, 202);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { outcome: "accepted", message: "queued" });
    assert.ok(elapsed < REQUEST_TIMEOUT_MS, `took ${elapsed} ms`);

    const stored = journal.get(deliveryKey("77", "9001", DELIVERY_A));
    assert.equal(stored?.receivedAt, "2026-12-01T10:00:01.000Z");
    assert.deepEqual(journal.payload(stored!.bodyDigest), opened, "HTTP transport preserved the exact bytes");
  } finally {
    await running.close();
  }
});

test("only the webhook path is served", async () => {
  const { ingress } = harness();
  const running = await startWebhookServer({ ingress });
  try {
    const other = await fetch(running.url.replace(WEBHOOK_PATH, "/"), { method: "POST", body: "{}" });
    assert.equal(other.status, 404);
    await other.arrayBuffer();

    const get = await fetch(running.url);
    assert.equal(get.status, 405);
    await get.arrayBuffer();

    const unsigned = await post(`${running.url}?ignored=1`, opened, { ...delivery(opened).headers, "x-hub-signature-256": undefined });
    assert.equal(unsigned.status, 401);
    assert.deepEqual(await unsigned.json(), { outcome: "rejected", message: "missing_signature" });
  } finally {
    await running.close();
  }
});

test("an oversized declared body is refused without reading it", async () => {
  const { ingress, logs } = harness([CURRENT_SECRET], ":memory:", 64);
  const running = await startWebhookServer({ ingress });
  try {
    const response = await post(running.url, opened, delivery(opened).headers);
    assert.equal(response.status, 413);
    await response.arrayBuffer();
    assert.equal(logs.at(-1)?.reason, "payload_too_large");
    assert.equal(logs.at(-1)?.bodyBytes, opened.byteLength);
  } finally {
    await running.close();
  }
});

test("an oversized streamed body is cut off at the limit", async () => {
  const { ingress, logs } = harness([CURRENT_SECRET], ":memory:", 64);
  const running = await startWebhookServer({ ingress });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = httpRequest(running.url, {
        method: "POST",
        headers: { ...delivery(opened).headers as Record<string, string>, "transfer-encoding": "chunked" },
      }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      outgoing.on("error", reject);
      outgoing.write(opened.subarray(0, 50));
      outgoing.write(opened.subarray(50, 120));
      outgoing.end(opened.subarray(120));
    });

    assert.equal(status, 413);
    assert.equal(logs.at(-1)?.reason, "payload_too_large");
    assert.ok((logs.at(-1)?.bodyBytes ?? 0) > 64);
  } finally {
    await running.close();
  }
});

test("the server bounds how long a request may take", () => {
  const { ingress } = harness();
  const server = createWebhookServer({ ingress });

  assert.equal(server.requestTimeout, REQUEST_TIMEOUT_MS);
  assert.equal(server.headersTimeout, REQUEST_TIMEOUT_MS);
  server.close();
});

test("serve-webhooks options default to loopback and require a journal path", () => {
  assert.deepEqual(parseServeArgs(["--journal", "deliveries.sqlite"]), {
    journal: "deliveries.sqlite",
    host: "127.0.0.1",
    port: 8787,
  });
  assert.deepEqual(parseServeArgs(["--journal", "j.sqlite", "--host", "0.0.0.0", "--port", "9000"]), {
    journal: "j.sqlite",
    host: "0.0.0.0",
    port: 9000,
  });
  assert.throws(() => parseServeArgs([]), /--journal <path> is required/);
  assert.throws(() => parseServeArgs(["--journal"]), /--journal requires a value/);
  assert.throws(() => parseServeArgs(["--journal", "--port"]), /--journal requires a value/);
  assert.throws(() => parseServeArgs(["--journal", "j", "--port", "70000"]), /--port must be/);
  assert.throws(() => parseServeArgs(["--journal", "j", "--port", "1.5"]), /--port must be/);
  assert.throws(() => parseServeArgs(["--journal", "j", "--verbose"]), /Unknown option: --verbose/);
});

test("webhook secrets are refused as arguments and read from the environment", () => {
  assert.throws(() => parseServeArgs(["--journal", "j", "--secret", "x"]), new RegExp(SECRET_ENV));
  assert.throws(() => parseServeArgs(["--journal", "j", "--secret=x"]), new RegExp(SECRET_ENV));

  assert.throws(() => webhookSecretsFromEnv({}), new RegExp(`${SECRET_ENV} must be set`));
  assert.throws(() => webhookSecretsFromEnv({ [SECRET_ENV]: "" }), /must be set/);
  assert.deepEqual(webhookSecretsFromEnv({ [SECRET_ENV]: "a" }), [{ id: "current", value: "a" }]);
  assert.deepEqual(webhookSecretsFromEnv({ [SECRET_ENV]: "a", [PREVIOUS_SECRET_ENV]: "" }), [
    { id: "current", value: "a" },
  ]);
  assert.deepEqual(webhookSecretsFromEnv({ [SECRET_ENV]: "a", [PREVIOUS_SECRET_ENV]: "b" }), [
    { id: "current", value: "a" },
    { id: "previous", value: "b" },
  ]);
  assert.throws(
    () => webhookSecretsFromEnv({ [SECRET_ENV]: "a", [PREVIOUS_SECRET_ENV]: "a" }),
    /must differ/,
  );
});
