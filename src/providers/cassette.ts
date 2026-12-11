import { TransportError, type ProviderResponse, type ProviderTransport } from "./types.ts";

/**
 * A recorded provider exchange. Cassettes let the conformance suite run
 * without live forge access: the transport replays the recorded responses
 * in order and refuses any request that was not recorded.
 */
export interface CassetteInteraction {
  path: string;
  status?: number;
  headers?: Record<string, string>;
  /** JSON response body. Serialized with JSON.stringify when replayed. */
  body?: unknown;
  /** Raw response text, for responses that are not JSON. */
  bodyText?: string;
  /** Simulates a request that never received a response. */
  error?: "unreachable";
}

export interface CassetteRequest {
  owner: string;
  repo: string;
  number: number;
  observedAt: string;
  perPage?: number;
}

export interface Cassette {
  name: string;
  description: string;
  requirements: string[];
  request: CassetteRequest;
  interactions: CassetteInteraction[];
  expect: CassetteExpectation;
}

export interface CassetteExpectation {
  status: "collected" | "unavailable";
  reason?: string;
  coverage?: Partial<Record<"files" | "checks" | "relatedChanges", "complete" | "partial" | "unknown">>;
  files?: unknown[];
  checks?: unknown[];
  relatedChanges?: unknown[];
  /** Each entry must appear inside at least one reported omission. */
  omissions?: string[];
  noOmissions?: boolean;
  subject?: { headSha?: string; baseSha?: string };
  revisionStable?: boolean | null;
}

export class CassetteMismatch extends Error {}

const COLLECTIONS = new Set(["files", "checks", "relatedChanges"]);
const COVERAGE = new Set(["complete", "partial", "unknown"]);

function fail(name: string, message: string): never {
  throw new Error(`Cassette ${name}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validates a parsed cassette document. Paths must be API paths, never
 * absolute URLs, so a cassette cannot describe traffic to another host.
 */
export function parseCassette(name: string, value: unknown, knownRequirements: ReadonlySet<string>): Cassette {
  if (!isRecord(value)) fail(name, "must be an object");
  const { description, requirements, request, interactions, expect } = value;
  if (typeof description !== "string" || description.length === 0) fail(name, "needs a description");
  if (!Array.isArray(requirements) || requirements.length === 0) fail(name, "needs at least one requirement");
  for (const requirement of requirements) {
    if (typeof requirement !== "string" || !knownRequirements.has(requirement)) {
      fail(name, `names unknown requirement ${JSON.stringify(requirement)}`);
    }
  }
  if (
    !isRecord(request)
    || typeof request.owner !== "string"
    || typeof request.repo !== "string"
    || !Number.isSafeInteger(request.number)
    || typeof request.observedAt !== "string"
    || (request.perPage !== undefined && !Number.isSafeInteger(request.perPage))
  ) {
    fail(name, "request needs owner, repo, number, and observedAt");
  }
  if (!Array.isArray(interactions) || interactions.length === 0) fail(name, "needs interactions");
  interactions.forEach((interaction, index) => {
    if (!isRecord(interaction)) fail(name, `interaction ${index} must be an object`);
    const { path, status, headers, body, bodyText, error } = interaction;
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /\s/.test(path)) {
      fail(name, `interaction ${index} path must be an API path`);
    }
    if (error !== undefined) {
      if (error !== "unreachable" || status !== undefined || body !== undefined || bodyText !== undefined) {
        fail(name, `interaction ${index} error must be "unreachable" with no response`);
      }
      return;
    }
    if (!Number.isSafeInteger(status) || (status as number) < 100 || (status as number) > 599) {
      fail(name, `interaction ${index} needs an HTTP status`);
    }
    if ((body === undefined) === (bodyText === undefined)) {
      fail(name, `interaction ${index} needs exactly one of body or bodyText`);
    }
    if (bodyText !== undefined && typeof bodyText !== "string") fail(name, `interaction ${index} bodyText must be text`);
    if (headers !== undefined && (!isRecord(headers) || Object.values(headers).some((item) => typeof item !== "string"))) {
      fail(name, `interaction ${index} headers must map names to text`);
    }
  });
  if (!isRecord(expect) || (expect.status !== "collected" && expect.status !== "unavailable")) {
    fail(name, "expect.status must be collected or unavailable");
  }
  if (expect.coverage !== undefined) {
    if (!isRecord(expect.coverage)) fail(name, "expect.coverage must be an object");
    for (const [key, state] of Object.entries(expect.coverage)) {
      if (!COLLECTIONS.has(key) || typeof state !== "string" || !COVERAGE.has(state)) {
        fail(name, `expect.coverage.${key} is not a coverage state for a collection`);
      }
    }
  }
  return {
    name,
    description,
    requirements: requirements as string[],
    request: request as unknown as CassetteRequest,
    interactions: interactions as CassetteInteraction[],
    expect: expect as unknown as CassetteExpectation,
  };
}

/** Replays a cassette strictly in recorded order. */
export class CassetteTransport implements ProviderTransport {
  readonly #name: string;
  readonly #interactions: readonly CassetteInteraction[];
  #next = 0;

  constructor(cassette: Pick<Cassette, "name" | "interactions">) {
    this.#name = cassette.name;
    this.#interactions = cassette.interactions;
  }

  get(path: string): Promise<ProviderResponse> {
    const interaction = this.#interactions[this.#next];
    if (!interaction) {
      return Promise.reject(new CassetteMismatch(`${this.#name}: unrecorded request GET ${path}`));
    }
    if (interaction.path !== path) {
      return Promise.reject(
        new CassetteMismatch(`${this.#name}: expected GET ${interaction.path}, got GET ${path}`),
      );
    }
    this.#next += 1;
    if (interaction.error === "unreachable") {
      return Promise.reject(new TransportError("unreachable"));
    }
    const text = interaction.bodyText ?? JSON.stringify(interaction.body);
    return Promise.resolve({
      status: interaction.status!,
      headers: { ...(interaction.headers ?? {}) },
      body: new TextEncoder().encode(text),
    });
  }

  /** Paths that were recorded but never requested. */
  unconsumed(): string[] {
    return this.#interactions.slice(this.#next).map((interaction) => interaction.path);
  }
}
