import { sha256 } from "../canonical.ts";

/**
 * Points at one value inside a provider response that was stored byte for
 * byte. `pointer` is an RFC 6901 JSON Pointer into that response; the empty
 * pointer is the whole document.
 */
export interface PayloadRef {
  digest: string;
  locator: string;
  pointer: string;
}

function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function jsonPointer(...tokens: (string | number)[]): string {
  return tokens.map((token) => `/${escapePointerToken(String(token))}`).join("");
}

/**
 * Content-addressed storage for raw provider responses. Normalized records
 * keep only the fields MaintainerTrace models; everything else the provider
 * sent stays reachable through a `PayloadRef`.
 */
export class PayloadStore {
  readonly #bodies = new Map<string, Uint8Array>();
  readonly #locators = new Map<string, Set<string>>();

  put(locator: string, body: Uint8Array): string {
    const digest = `sha256:${sha256(body)}`;
    if (!this.#bodies.has(digest)) {
      this.#bodies.set(digest, new Uint8Array(body));
      this.#locators.set(digest, new Set());
    }
    this.#locators.get(digest)!.add(locator);
    return digest;
  }

  ref(digest: string, locator: string, pointer = ""): PayloadRef {
    if (!this.#bodies.has(digest)) {
      throw new Error(`Unknown payload ${digest}`);
    }
    return { digest, locator, pointer };
  }

  /** Returns a copy of the stored bytes, verified against their digest. */
  bytes(digest: string): Uint8Array {
    const body = this.#bodies.get(digest);
    if (!body) throw new Error(`Unknown payload ${digest}`);
    if (`sha256:${sha256(body)}` !== digest) {
      throw new Error(`Payload ${digest} does not match its digest`);
    }
    return new Uint8Array(body);
  }

  locators(digest: string): string[] {
    return [...(this.#locators.get(digest) ?? [])].sort();
  }

  digests(): string[] {
    return [...this.#bodies.keys()].sort();
  }

  /** Parses the stored response and returns the value the reference points at. */
  resolve(ref: PayloadRef): unknown {
    let value: unknown = JSON.parse(Buffer.from(this.bytes(ref.digest)).toString("utf8"));
    if (ref.pointer === "") return value;
    if (!ref.pointer.startsWith("/")) {
      throw new Error(`Invalid JSON pointer: ${ref.pointer}`);
    }
    for (const raw of ref.pointer.slice(1).split("/")) {
      const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      if (Array.isArray(value) && /^(0|[1-9]\d*)$/.test(token) && Number(token) < value.length) {
        value = value[Number(token)];
      } else if (
        value !== null
        && typeof value === "object"
        && !Array.isArray(value)
        && Object.hasOwn(value, token)
      ) {
        value = (value as Record<string, unknown>)[token];
      } else {
        throw new Error(`JSON pointer ${ref.pointer} does not resolve in ${ref.digest}`);
      }
    }
    return value;
  }
}
