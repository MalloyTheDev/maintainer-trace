import { readFileSync } from "node:fs";
import { GitHubWebhookIngress, type IngressLogEvent, type IngressRequest } from "../../src/ingress/github-webhook.ts";
import { SqliteDeliveryJournal } from "../../src/ingress/journal.ts";
import { signGitHubPayload, type WebhookSecret } from "../../src/ingress/signature.ts";

// Test-only secrets. They protect nothing and must never be reused.
export const CURRENT_SECRET: WebhookSecret = { id: "current", value: "test-only-current-secret-6b1f" };
export const PREVIOUS_SECRET: WebhookSecret = { id: "previous", value: "test-only-previous-secret-93ad" };
export const RETIRED_SECRET: WebhookSecret = { id: "retired", value: "test-only-retired-secret-0c4e" };

export const PAYLOAD_SENTINEL = "PRIVATE-PAYLOAD-SENTINEL";

export const DELIVERY_A = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
export const DELIVERY_B = "8e1f0a4c-cc78-11e3-81ab-4c9367dc0958";
export const DELIVERY_C = "9a2b7d10-cc78-11e3-81ab-4c9367dc0958";
export const DELIVERY_D = "a4c6e8f0-cc78-11e3-81ab-4c9367dc0958";

/** Reads a fixture as untouched bytes. Formatting and the final newline are part of the signed body. */
export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`../fixtures/webhooks/${name}`, import.meta.url)));
}

export interface DeliveryOptions {
  event?: string;
  deliveryId?: string;
  secret?: WebhookSecret | null;
  signature?: string;
  contentType?: string;
  method?: string;
  receivedAt?: string;
}

export function delivery(body: Uint8Array, options: DeliveryOptions = {}): IngressRequest {
  const headers: Record<string, string | undefined> = {
    "content-type": options.contentType ?? "application/json",
    "x-github-event": options.event ?? "pull_request",
    "x-github-delivery": options.deliveryId ?? DELIVERY_A,
    "x-github-hook-id": "123456",
    "user-agent": "GitHub-Hookshot/test",
  };
  const secret = options.secret === undefined ? CURRENT_SECRET : options.secret;
  if (options.signature !== undefined) {
    headers["x-hub-signature-256"] = options.signature;
  } else if (secret !== null) {
    headers["x-hub-signature-256"] = signGitHubPayload(body, secret.value);
  }
  return {
    method: options.method ?? "POST",
    headers,
    body,
    receivedAt: options.receivedAt ?? "2026-12-01T10:00:01.000Z",
  };
}

export interface Harness {
  ingress: GitHubWebhookIngress;
  journal: SqliteDeliveryJournal;
  logs: IngressLogEvent[];
}

export function harness(
  secrets: readonly WebhookSecret[] = [CURRENT_SECRET, PREVIOUS_SECRET],
  location = ":memory:",
  maxBodyBytes?: number,
): Harness {
  const journal = new SqliteDeliveryJournal(location);
  const logs: IngressLogEvent[] = [];
  const ingress = new GitHubWebhookIngress({
    secrets,
    journal,
    logger: (event) => logs.push(event),
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
  });
  return { ingress, journal, logs };
}
