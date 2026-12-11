#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evaluate, verifyDecisionTrace } from "./engine.ts";
import type { ChangeSnapshot, DecisionTrace, MaintainerPolicy } from "./model.ts";
import { renderMarkdown, renderTerminal } from "./render.ts";

const SECRET_ENV = "MAINTAINER_TRACE_WEBHOOK_SECRET";
const PREVIOUS_SECRET_ENV = "MAINTAINER_TRACE_WEBHOOK_SECRET_PREVIOUS";

const HELP = `MaintainerTrace

Usage:
  maintainer-trace evaluate <snapshot.json> [options]
  maintainer-trace verify <trace.json>
  maintainer-trace serve-webhooks --journal <path> [--host <host>] [--port <port>]

Options:
  --policy <path>         Policy JSON (required for evaluate)
  --format <json|text|markdown>
  --pretty                Alias for --format text
  --output <path>         Write output to a file instead of stdout
  --evaluated-at <ISO>    Fixed run timestamp for reproducible fixtures
  --help                  Show this help

serve-webhooks:
  Receives GitHub webhooks at POST /webhooks/github, verifies
  X-Hub-Signature-256 before parsing, and journals each delivery with a
  queued job in the SQLite file given by --journal. It never calls GitHub.
  --host defaults to 127.0.0.1 and --port to 8787. Put the webhook secret in
  ${SECRET_ENV}. During rotation, put the old one in
  ${PREVIOUS_SECRET_ENV}. Serve it behind TLS.
`;

interface ParsedArgs {
  command: string;
  input?: string;
  policyPath?: string;
  format: "json" | "text" | "markdown";
  output?: string;
  evaluatedAt?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help", format: "json" };
  }

  const [command, input, ...options] = argv;
  const parsed: ParsedArgs = {
    command,
    input,
    format: "json",
  };
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === "--pretty") {
      parsed.format = "text";
    } else if (option === "--policy") {
      parsed.policyPath = options[++index] ?? "";
    } else if (option === "--format") {
      const value = options[++index];
      if (value !== "json" && value !== "text" && value !== "markdown") {
        throw new Error(`Unsupported format: ${value}`);
      }
      parsed.format = value;
    } else if (option === "--output") {
      parsed.output = options[++index] ?? "";
    } else if (option === "--evaluated-at") {
      parsed.evaluatedAt = options[++index] ?? "";
    } else {
      throw new Error(`Unknown option: ${option}`);
    }
  }
  return parsed;
}

async function readJson<T>(path: string): Promise<T> {
  const contents = await readFile(resolve(path), "utf8");
  return JSON.parse(contents) as T;
}

async function emit(value: string, output?: string): Promise<void> {
  if (output) {
    await writeFile(resolve(output), value, "utf8");
  } else {
    process.stdout.write(value);
  }
}

async function serveWebhooks(argv: string[]): Promise<void> {
  // Loaded on demand so evaluate and verify never open the SQLite module.
  const [{ GitHubWebhookIngress }, { SqliteDeliveryJournal }, server] = await Promise.all([
    import("./ingress/github-webhook.ts"),
    import("./ingress/journal.ts"),
    import("./ingress/server.ts"),
  ]);
  const { parseServeArgs, startWebhookServer, webhookSecretsFromEnv } = server;
  if (server.SECRET_ENV !== SECRET_ENV || server.PREVIOUS_SECRET_ENV !== PREVIOUS_SECRET_ENV) {
    throw new Error("Webhook secret environment names are out of sync");
  }
  const options = parseServeArgs(argv);
  const secrets = webhookSecretsFromEnv(process.env);
  const journal = new SqliteDeliveryJournal(resolve(options.journal));
  const ingress = new GitHubWebhookIngress({
    secrets,
    journal,
    logger: (event) => process.stderr.write(`${JSON.stringify(event)}\n`),
  });
  const running = await startWebhookServer({ ingress, host: options.host, port: options.port });
  process.stderr.write(`maintainer-trace: receiving GitHub webhooks at ${running.url}\n`);
  const stop = (): void => {
    running.close().finally(() => journal.close());
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "serve-webhooks" && !argv.includes("--help") && !argv.includes("-h")) {
    await serveWebhooks(argv.slice(1));
    return;
  }
  const args = parseArgs(argv);
  if (args.command === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (!args.input) {
    throw new Error("An input JSON path is required");
  }

  if (args.command === "verify") {
    const trace = await readJson<DecisionTrace>(args.input);
    const errors = verifyDecisionTrace(trace);
    if (errors.length > 0) {
      for (const error of errors) process.stderr.write(`FAIL: ${error}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`PASS ${trace.traceId} ${trace.integrity.decisionDigest}\n`);
    return;
  }

  if (args.command !== "evaluate") {
    throw new Error(`Unknown command: ${args.command}`);
  }
  if (!args.policyPath) {
    throw new Error("--policy <path> is required for evaluate");
  }
  const [snapshot, policy] = await Promise.all([
    readJson<ChangeSnapshot>(args.input),
    readJson<MaintainerPolicy>(args.policyPath),
  ]);
  const trace = evaluate(snapshot, policy, args.evaluatedAt);
  const rendered = args.format === "text"
    ? renderTerminal(trace)
    : args.format === "markdown"
      ? renderMarkdown(trace)
      : `${JSON.stringify(trace, null, 2)}\n`;
  await emit(rendered, args.output);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`maintainer-trace: ${message}\n`);
  process.exitCode = 1;
});
