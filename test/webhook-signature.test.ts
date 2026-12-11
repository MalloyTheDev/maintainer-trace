import assert from "node:assert/strict";
import test from "node:test";
import {
  assertWebhookSecrets,
  signGitHubPayload,
  verifyGitHubSignature,
} from "../src/ingress/signature.ts";
import {
  CURRENT_SECRET,
  PREVIOUS_SECRET,
  RETIRED_SECRET,
  fixtureBytes,
} from "./support/webhooks.ts";

const body = fixtureBytes("pull-request-opened.json");

test("a signature over the untouched bytes verifies and names the secret that matched", () => {
  const header = signGitHubPayload(body, CURRENT_SECRET.value);

  assert.match(header, /^sha256=[0-9a-f]{64}$/);
  assert.deepEqual(
    verifyGitHubSignature(body, header, [CURRENT_SECRET, PREVIOUS_SECRET]),
    { ok: true, keyId: "current" },
  );
});

test("GitHub's documented example signature verifies", () => {
  // From GitHub's "Validating webhook deliveries" guide.
  const example = new TextEncoder().encode("Hello, World!");
  const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

  assert.deepEqual(
    verifyGitHubSignature(example, header, [{ id: "docs", value: "It's a Secret to Everybody" }]),
    { ok: true, keyId: "docs" },
  );
});

test("a signature from an unknown secret is invalid", () => {
  const header = signGitHubPayload(body, RETIRED_SECRET.value);

  assert.deepEqual(
    verifyGitHubSignature(body, header, [CURRENT_SECRET, PREVIOUS_SECRET]),
    { ok: false, reason: "invalid_signature" },
  );
});

test("changing one byte of the body invalidates the signature", () => {
  const header = signGitHubPayload(body, CURRENT_SECRET.value);
  const tampered = new Uint8Array(body);
  tampered[10] = tampered[10]! ^ 0x01;

  assert.deepEqual(
    verifyGitHubSignature(tampered, header, [CURRENT_SECRET]),
    { ok: false, reason: "invalid_signature" },
  );
});

test("re-encoding the JSON, even without changing its meaning, invalidates the signature", () => {
  const header = signGitHubPayload(body, CURRENT_SECRET.value);
  const reencoded = new TextEncoder().encode(JSON.stringify(JSON.parse(new TextDecoder().decode(body))));

  assert.notDeepEqual(reencoded, body);
  assert.deepEqual(
    verifyGitHubSignature(reencoded, header, [CURRENT_SECRET]),
    { ok: false, reason: "invalid_signature" },
  );
});

test("a missing signature is reported as missing", () => {
  assert.deepEqual(verifyGitHubSignature(body, undefined, [CURRENT_SECRET]), {
    ok: false,
    reason: "missing_signature",
  });
  assert.deepEqual(verifyGitHubSignature(body, "", [CURRENT_SECRET]), {
    ok: false,
    reason: "missing_signature",
  });
});

test("malformed signature headers are rejected before any comparison", () => {
  const valid = signGitHubPayload(body, CURRENT_SECRET.value);
  const sha1 = `sha1=${"a".repeat(40)}`;
  for (const header of [
    sha1,
    "sha256=",
    `sha256=${"z".repeat(64)}`,
    valid.slice(0, -2),
    `${valid}00`,
    valid.replace("sha256=", ""),
    `${valid},${valid}`,
  ]) {
    assert.deepEqual(
      verifyGitHubSignature(body, header, [CURRENT_SECRET]),
      { ok: false, reason: "malformed_signature" },
      header,
    );
  }
});

test("upper-case hex digits are accepted because the digest is case-insensitive", () => {
  const header = signGitHubPayload(body, CURRENT_SECRET.value);
  const upper = `sha256=${header.slice("sha256=".length).toUpperCase()}`;

  assert.deepEqual(verifyGitHubSignature(body, upper, [CURRENT_SECRET]), {
    ok: true,
    keyId: "current",
  });
});

test("during rotation the previous secret still verifies; after rotation it does not", () => {
  const signedWithPrevious = signGitHubPayload(body, PREVIOUS_SECRET.value);

  assert.deepEqual(
    verifyGitHubSignature(body, signedWithPrevious, [CURRENT_SECRET, PREVIOUS_SECRET]),
    { ok: true, keyId: "previous" },
  );
  assert.deepEqual(
    verifyGitHubSignature(body, signedWithPrevious, [CURRENT_SECRET]),
    { ok: false, reason: "invalid_signature" },
  );
});

test("secret configuration is validated", () => {
  assert.throws(() => assertWebhookSecrets([]), /At least one webhook secret/);
  assert.throws(() => assertWebhookSecrets([{ id: "has space", value: "x" }]), /secret ids/);
  assert.throws(() => assertWebhookSecrets([{ id: "", value: "x" }]), /secret ids/);
  assert.throws(
    () => assertWebhookSecrets([CURRENT_SECRET, { id: "current", value: "other" }]),
    /Duplicate webhook secret id: current/,
  );
  assert.throws(() => assertWebhookSecrets([{ id: "empty", value: "" }]), /Webhook secret empty is empty/);
  assert.doesNotThrow(() => assertWebhookSecrets([CURRENT_SECRET, PREVIOUS_SECRET]));
});

test("secret validation errors never include the secret value", () => {
  try {
    assertWebhookSecrets([{ id: "bad id", value: "do-not-print-me" }]);
    assert.fail("expected a validation error");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes("do-not-print-me"));
  }
});
