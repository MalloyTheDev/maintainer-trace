import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A webhook secret that may verify deliveries. Several secrets can be active
 * at once so a secret can be rotated without dropping deliveries. The `id` is
 * the only part of a secret that is ever recorded or logged.
 */
export interface WebhookSecret {
  id: string;
  value: string;
}

export type SignatureFailure =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature";

export type SignatureResult =
  | { ok: true; keyId: string }
  | { ok: false; reason: SignatureFailure };

const SIGNATURE_HEADER = /^sha256=([0-9a-f]{64})$/;
const SECRET_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function assertWebhookSecrets(secrets: readonly WebhookSecret[]): void {
  if (secrets.length === 0) {
    throw new Error("At least one webhook secret is required");
  }
  const ids = new Set<string>();
  for (const secret of secrets) {
    if (!SECRET_ID.test(secret.id)) {
      throw new Error("Webhook secret ids must be 1 to 64 letters, digits, dots, underscores, or hyphens");
    }
    if (ids.has(secret.id)) {
      throw new Error(`Duplicate webhook secret id: ${secret.id}`);
    }
    ids.add(secret.id);
    if (typeof secret.value !== "string" || secret.value.length === 0) {
      throw new Error(`Webhook secret ${secret.id} is empty`);
    }
  }
}

/** Computes the `X-Hub-Signature-256` header value GitHub sends for `body`. */
export function signGitHubPayload(body: Uint8Array, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * Verifies `X-Hub-Signature-256` over the untouched request bytes.
 *
 * The digest is compared with `timingSafeEqual`, and every configured secret
 * is compared even after a match, so the time taken does not reveal which
 * secret matched or how many bytes of a forged signature were correct.
 * The body is never parsed here.
 */
export function verifyGitHubSignature(
  body: Uint8Array,
  header: string | undefined,
  secrets: readonly WebhookSecret[],
): SignatureResult {
  if (header === undefined || header.length === 0) {
    return { ok: false, reason: "missing_signature" };
  }
  const match = SIGNATURE_HEADER.exec(header.trim().toLowerCase());
  if (!match) {
    return { ok: false, reason: "malformed_signature" };
  }
  const received = Buffer.from(match[1]!, "hex");

  let matchedKeyId: string | undefined;
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret.value).update(body).digest();
    if (timingSafeEqual(expected, received) && matchedKeyId === undefined) {
      matchedKeyId = secret.id;
    }
  }

  return matchedKeyId === undefined
    ? { ok: false, reason: "invalid_signature" }
    : { ok: true, keyId: matchedKeyId };
}
