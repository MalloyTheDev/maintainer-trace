import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCassette, type Cassette } from "../../src/providers/cassette.ts";
import { REQUIREMENT_IDS } from "../../src/providers/conformance.ts";

export const GITHUB_CASSETTE_DIR = join(import.meta.dirname, "..", "fixtures", "github");

export function loadGitHubCassettes(): Cassette[] {
  return readdirSync(GITHUB_CASSETTE_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) =>
      parseCassette(
        file.slice(0, -".json".length),
        JSON.parse(readFileSync(join(GITHUB_CASSETTE_DIR, file), "utf8")),
        REQUIREMENT_IDS,
      )
    );
}

export function loadGitHubCassette(name: string): Cassette {
  const cassette = loadGitHubCassettes().find((item) => item.name === name);
  if (!cassette) throw new Error(`No cassette named ${name}`);
  return cassette;
}
