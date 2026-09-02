import { hashCanonical } from "./canonical.ts";
import type {
  EvidenceKind,
  EvidenceRecord,
  EvidenceSource,
} from "./model.ts";

export class EvidenceLedger {
  readonly #records = new Map<string, EvidenceRecord>();

  add(
    kind: EvidenceKind,
    claim: string,
    source: EvidenceSource,
    data: unknown,
    coverage: "complete" | "partial" | "unknown" = "complete",
    sensitivity: "public" | "private" | "secret_redacted" = "public",
  ): string {
    const material = { kind, claim, source, data, sensitivity, coverage };
    const digest = hashCanonical(material);
    const id = `ev-${digest.slice(0, 16)}`;
    this.#records.set(id, { id, ...material, digest });
    return id;
  }

  has(id: string): boolean {
    return this.#records.has(id);
  }

  records(): EvidenceRecord[] {
    return [...this.#records.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    );
  }
}
