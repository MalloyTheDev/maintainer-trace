import { sha256 } from "../canonical.ts";
import type { DeliveryJournal, DeliveryOrdering } from "./journal.ts";
import {
  assertWebhookSecrets,
  verifyGitHubSignature,
  type WebhookSecret,
} from "./signature.ts";

/** GitHub caps webhook payloads at 25 MB and does not deliver larger ones. */
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

const DELIVERY_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;
const ACTION_NAME = /^[a-z_]{1,64}$/;

/** Events journaled for audit but never queued for analysis. */
const NON_WORK_EVENTS = new Set(["ping"]);

/** Events whose payload carries a subject with an `updated_at` timestamp. */
const SUBJECT_FIELDS: Record<string, "pull_request" | "issue"> = {
  issue_comment: "issue",
  issues: "issue",
  pull_request: "pull_request",
  pull_request_review: "pull_request",
  pull_request_review_comment: "pull_request",
  pull_request_review_thread: "pull_request",
};

export interface IngressRequest {
  method: string;
  /** Header names must already be lower-case, as Node.js presents them. */
  headers: Readonly<Record<string, string | undefined>>;
  /** The untouched request bytes. They are never re-encoded before verification or storage. */
  body: Uint8Array;
  receivedAt: string;
}

export type IngressOutcome =
  | "accepted"
  | "journaled"
  | "redelivered"
  | "replayed_body"
  | "conflict"
  | "rejected"
  | "unavailable";

export type RejectionReason =
  | "method_not_allowed"
  | "payload_too_large"
  | "unsupported_media_type"
  | "missing_event"
  | "malformed_event"
  | "missing_delivery_id"
  | "malformed_delivery_id"
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature"
  | "malformed_payload";

export interface IngressResponse {
  status: number;
  body: string;
  outcome: IngressOutcome;
  reason?: RejectionReason;
  deliveryKey?: string;
  ordering?: DeliveryOrdering;
}

/**
 * A structured log event. It deliberately has no field that could hold a
 * header value, a secret, or payload content. `bodyDigest` is a prefix of the
 * SHA-256 of the raw body, enough to correlate with the journal.
 */
export interface IngressLogEvent {
  outcome: IngressOutcome;
  status: number;
  reason?: RejectionReason;
  deliveryId?: string;
  event?: string;
  keyId?: string;
  bodyDigest?: string;
  bodyBytes: number;
  ordering?: DeliveryOrdering;
}

export type IngressLogger = (event: IngressLogEvent) => void;

export interface GitHubWebhookIngressOptions {
  secrets: readonly WebhookSecret[];
  journal: DeliveryJournal;
  logger?: IngressLogger;
  maxBodyBytes?: number;
}

interface PayloadIdentity {
  installationId: string;
  repositoryId: string;
  action: string | null;
  subjectKey: string | null;
  subjectUpdatedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function idOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const id = value.id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
  return undefined;
}

function identify(event: string, payload: Record<string, unknown>): PayloadIdentity {
  const installationId = idOf(payload.installation) ?? "none";
  const repositoryId = idOf(payload.repository) ?? "none";
  const action = typeof payload.action === "string" && ACTION_NAME.test(payload.action)
    ? payload.action
    : null;

  let subjectKey: string | null = null;
  let subjectUpdatedAt: string | null = null;
  const field = SUBJECT_FIELDS[event];
  const subject = field === undefined ? undefined : payload[field];
  if (isRecord(subject) && typeof subject.number === "number" && Number.isSafeInteger(subject.number)) {
    // Pull requests and issues share one number space per repository. An issue
    // comment on a pull request is keyed to the pull request.
    const kind = field === "pull_request" || isRecord(subject.pull_request) ? "pull_request" : "issue";
    subjectKey = `${repositoryId}:${kind}:${subject.number}`;
    if (typeof subject.updated_at === "string" && !Number.isNaN(Date.parse(subject.updated_at))) {
      subjectUpdatedAt = subject.updated_at;
    }
  }

  return { installationId, repositoryId, action, subjectKey, subjectUpdatedAt };
}

function respond(status: number, outcome: IngressOutcome, message: string): IngressResponse {
  return { status, outcome, body: `${JSON.stringify({ outcome, message })}\n` };
}

/**
 * The GitHub webhook ingress boundary.
 *
 * Order of operations: size and header checks, signature verification over the
 * raw bytes, then and only then JSON parsing, then one journal transaction that
 * stores the bytes, the delivery record, and the queued job. No network call
 * and no analysis happens here, so the response returns well inside GitHub's
 * ten-second window.
 */
export class GitHubWebhookIngress {
  readonly #secrets: readonly WebhookSecret[];
  readonly #journal: DeliveryJournal;
  readonly #logger: IngressLogger;
  readonly #maxBodyBytes: number;

  constructor(options: GitHubWebhookIngressOptions) {
    assertWebhookSecrets(options.secrets);
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
      throw new Error("maxBodyBytes must be a positive integer");
    }
    this.#secrets = options.secrets.map((secret) => ({ ...secret }));
    this.#journal = options.journal;
    this.#logger = options.logger ?? (() => {});
    this.#maxBodyBytes = maxBodyBytes;
  }

  get maxBodyBytes(): number {
    return this.#maxBodyBytes;
  }

  /** Rejects a body the transport stopped reading because it exceeded the limit. */
  rejectOversized(bodyBytes: number): IngressResponse {
    this.#logger({ outcome: "rejected", status: 413, reason: "payload_too_large", bodyBytes });
    return { ...respond(413, "rejected", "payload_too_large"), reason: "payload_too_large" };
  }

  receive(request: IngressRequest): IngressResponse {
    const bodyBytes = request.body.byteLength;
    const reject = (
      status: number,
      reason: RejectionReason,
      context: Partial<IngressLogEvent> = {},
    ): IngressResponse => {
      this.#logger({ outcome: "rejected", status, reason, bodyBytes, ...context });
      return { ...respond(status, "rejected", reason), reason };
    };

    if (request.method !== "POST") return reject(405, "method_not_allowed");
    if (bodyBytes > this.#maxBodyBytes) return this.rejectOversized(bodyBytes);

    const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return reject(415, "unsupported_media_type");

    const event = request.headers["x-github-event"];
    if (event === undefined || event.length === 0) return reject(400, "missing_event");
    if (!EVENT_NAME.test(event)) return reject(400, "malformed_event");

    const deliveryId = request.headers["x-github-delivery"];
    if (deliveryId === undefined || deliveryId.length === 0) {
      return reject(400, "missing_delivery_id", { event });
    }
    if (!DELIVERY_ID.test(deliveryId)) return reject(400, "malformed_delivery_id", { event });

    const verification = verifyGitHubSignature(
      request.body,
      request.headers["x-hub-signature-256"],
      this.#secrets,
    );
    if (!verification.ok) {
      return reject(401, verification.reason, { event, deliveryId });
    }

    const bodyDigest = sha256(request.body);
    const logContext = {
      deliveryId,
      event,
      keyId: verification.keyId,
      bodyDigest: bodyDigest.slice(0, 12),
      bodyBytes,
    };

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(request.body).toString("utf8"));
    } catch {
      // The parser's message can quote payload text, so it is not logged.
      return reject(400, "malformed_payload", logContext);
    }
    if (!isRecord(payload)) return reject(400, "malformed_payload", logContext);

    const identity = identify(event, payload);
    const enqueue = !NON_WORK_EVENTS.has(event);

    let result;
    try {
      result = this.#journal.record({
        record: {
          provider: "github",
          installationId: identity.installationId,
          repositoryId: identity.repositoryId,
          deliveryId,
          event,
          action: identity.action,
          keyId: verification.keyId,
          bodyDigest,
          bodyBytes,
          subjectKey: identity.subjectKey,
          subjectUpdatedAt: identity.subjectUpdatedAt,
          receivedAt: request.receivedAt,
        },
        body: request.body,
        enqueue,
      });
    } catch {
      // Storage errors can echo bound values, so only the outcome is logged.
      this.#logger({ outcome: "unavailable", status: 503, ...logContext });
      return respond(503, "unavailable", "delivery journal unavailable");
    }

    switch (result.kind) {
      case "accepted": {
        const outcome: IngressOutcome = enqueue ? "accepted" : "journaled";
        this.#logger({ outcome, status: 202, ordering: result.ordering, ...logContext });
        return {
          ...respond(202, outcome, enqueue ? "queued" : "journaled without work"),
          deliveryKey: result.deliveryKey,
          ordering: result.ordering,
        };
      }
      case "redelivered":
        this.#logger({ outcome: "redelivered", status: 200, ...logContext });
        return {
          ...respond(200, "redelivered", "already journaled; no new work"),
          deliveryKey: result.deliveryKey,
        };
      case "replayed_body":
        this.#logger({ outcome: "replayed_body", status: 200, ...logContext });
        return {
          ...respond(200, "replayed_body", "identical body already journaled; no new work"),
          deliveryKey: result.originalDeliveryKey,
        };
      case "conflict":
        this.#logger({ outcome: "conflict", status: 409, ...logContext });
        return {
          ...respond(409, "conflict", "delivery id already journaled with a different body"),
          deliveryKey: result.deliveryKey,
        };
    }
  }
}
