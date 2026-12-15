import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { GitHubWebhookIngress, IngressRequest } from "./github-webhook.ts";
import type { WebhookSecret } from "./signature.ts";

export const WEBHOOK_PATH = "/webhooks/github";

/** GitHub stops waiting after ten seconds; the server never holds a request longer. */
export const REQUEST_TIMEOUT_MS = 10_000;

export interface WebhookServerOptions {
  ingress: GitHubWebhookIngress;
  host?: string;
  port?: number;
  now?: () => Date;
}

export interface RunningWebhookServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

class BodyTooLarge extends Error {
  readonly bytes: number;

  constructor(bytes: number) {
    super("Request body exceeds the configured limit");
    this.bytes = bytes;
  }
}

function readBody(request: IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge(declared));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > limit) {
        request.removeAllListeners("data");
        reject(new BodyTooLarge(total));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks, total))));
    request.on("error", reject);
  });
}

function singleHeaders(request: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

/** Serves the ingress on one path. Everything else is 404. */
export function createWebhookServer(options: WebhookServerOptions): Server {
  const now = options.now ?? (() => new Date());
  const server = createServer((request, response) => {
    const send = (status: number, body: string): void => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(body);
    };

    const path = (request.url ?? "").split("?")[0];
    if (path !== WEBHOOK_PATH) {
      request.resume();
      send(404, `${JSON.stringify({ outcome: "rejected", message: "not_found" })}\n`);
      return;
    }

    readBody(request, options.ingress.maxBodyBytes).then(
      (body) => {
        const ingressRequest: IngressRequest = {
          method: request.method ?? "",
          headers: singleHeaders(request),
          body,
          receivedAt: now().toISOString(),
        };
        const result = options.ingress.receive(ingressRequest);
        send(result.status, result.body);
      },
      (error: unknown) => {
        if (error instanceof BodyTooLarge) {
          // Report through the ingress so the rejection is logged consistently.
          const result = options.ingress.rejectOversized(error.bytes);
          response.setHeader("connection", "close");
          response.once("finish", () => request.destroy());
          send(result.status, result.body);
          return;
        }
        send(400, `${JSON.stringify({ outcome: "rejected", message: "unreadable_body" })}\n`);
      },
    );
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  return server;
}

export async function startWebhookServer(options: WebhookServerOptions): Promise<RunningWebhookServer> {
  const server = createWebhookServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    server,
    url: `http://${host}:${address.port}${WEBHOOK_PATH}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}

export const SECRET_ENV = "MAINTAINER_TRACE_WEBHOOK_SECRET";
export const PREVIOUS_SECRET_ENV = "MAINTAINER_TRACE_WEBHOOK_SECRET_PREVIOUS";

export interface ServeOptions {
  journal: string;
  host: string;
  port: number;
}

/**
 * Parses `serve-webhooks` options. Secrets are deliberately not accepted as
 * arguments, because process arguments are visible to other local users.
 */
export function parseServeArgs(argv: readonly string[]): ServeOptions {
  let journal: string | undefined;
  let host = "127.0.0.1";
  let port = 8787;
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[index + 1];
    if (option === "--journal" || option === "--host" || option === "--port") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${option} requires a value`);
      }
      index += 1;
      if (option === "--journal") journal = value;
      else if (option === "--host") host = value;
      else {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error("--port must be an integer from 0 to 65535");
        }
        port = parsed;
      }
    } else if (option === "--secret" || option?.startsWith("--secret=")) {
      throw new Error(`Pass webhook secrets through ${SECRET_ENV}, not arguments`);
    } else {
      throw new Error(`Unknown option: ${option}`);
    }
  }
  if (journal === undefined || journal.length === 0) {
    throw new Error("--journal <path> is required");
  }
  return { journal, host, port };
}

/** Reads the current and, during rotation, previous webhook secret from the environment. */
export function webhookSecretsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): WebhookSecret[] {
  const current = env[SECRET_ENV];
  if (current === undefined || current.length === 0) {
    throw new Error(`${SECRET_ENV} must be set`);
  }
  const secrets: WebhookSecret[] = [{ id: "current", value: current }];
  const previous = env[PREVIOUS_SECRET_ENV];
  if (previous !== undefined && previous.length > 0) {
    if (previous === current) {
      throw new Error(`${PREVIOUS_SECRET_ENV} must differ from ${SECRET_ENV}`);
    }
    secrets.push({ id: "previous", value: previous });
  }
  return secrets;
}
