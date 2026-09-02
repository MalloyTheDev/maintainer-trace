#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evaluate, verifyDecisionTrace } from "./engine.ts";
import type { ChangeSnapshot, DecisionTrace, MaintainerPolicy } from "./model.ts";
import { renderMarkdown, renderTerminal } from "./render.ts";

const HELP = `MaintainerTrace

Usage:
  maintainer-trace evaluate <snapshot.json> [options]
  maintainer-trace verify <trace.json>

Options:
  --policy <path>         Policy JSON (required for evaluate)
  --format <json|text|markdown>
  --pretty                Alias for --format text
  --output <path>         Write output to a file instead of stdout
  --evaluated-at <ISO>    Fixed run timestamp for reproducible fixtures
  --help                  Show this help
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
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
