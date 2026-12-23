import type { ChangedFile, ChangeSnapshot, CheckRecord, RelatedChange, SubjectRef } from "../model.ts";
import type { PayloadRef, PayloadStore } from "./payload-store.ts";

export type CoverageState = "complete" | "partial" | "unknown";

/** A normalized value and the exact provider bytes it came from. */
export interface ProviderItem<T> {
  value: T;
  payload: PayloadRef;
}

/** Every provider collection says how complete it is and what it left out. */
export interface ProviderCollection<T> {
  items: ProviderItem<T>[];
  coverage: CoverageState;
  omissions: string[];
  /** Why parts could not be read, so a caller can tell an outage from a permanent gap. */
  failures: ProviderFailure[];
}

export interface ProviderResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

/** Raised by a transport when no HTTP response was received at all. */
export class TransportError extends Error {}

/**
 * The only object that talks to a forge. A live implementation owns the
 * credential; nothing it returns carries that credential. `path` is an API
 * path with its query, such as `/repos/o/r/pulls/1`.
 */
export interface ProviderTransport {
  get(path: string): Promise<ProviderResponse>;
}

export type ProviderFailure =
  | "provider_unreachable"
  | "unauthenticated"
  | "permission_denied"
  | "installation_suspended"
  | "rate_limited"
  | "not_found_or_no_access"
  | "provider_error"
  /** An answer that repeating the same request would not change, such as 422 or an unfollowed redirect. */
  | "request_refused"
  | "malformed_response";

export interface ChangeRequestLocator {
  owner: string;
  repo: string;
  number: number;
}

export interface CollectOptions {
  observedAt: string;
  store?: PayloadStore;
  /** Page size for list endpoints. */
  perPage?: number;
}

export interface RevisionCheck {
  initialHeadSha: string;
  initialBaseSha: string;
  finalHeadSha: string | null;
  finalBaseSha: string | null;
  /** True when re-read and unchanged, false when it moved, null when it could not be re-read. */
  stable: boolean | null;
  /** Why the re-read failed. Set only when `stable` is null. */
  failure?: ProviderFailure;
}

export type ProviderCollectionResult =
  | {
    status: "collected";
    /** Deep-frozen, bounded input for analyzers. */
    snapshot: ChangeSnapshot;
    subject: ProviderItem<SubjectRef>;
    collections: {
      files: ProviderCollection<ChangedFile>;
      checks: ProviderCollection<CheckRecord>;
      relatedChanges: ProviderCollection<RelatedChange>;
    };
    revision: RevisionCheck;
    store: PayloadStore;
  }
  | {
    status: "unavailable";
    reason: ProviderFailure;
    omissions: string[];
    store: PayloadStore;
  };

/**
 * What every forge adapter implements. Implementing it says nothing about
 * support: see `assessProvider` in conformance.ts.
 */
export interface ProviderAdapter {
  readonly provider: "github" | "gitlab" | "forgejo";
  collect(
    transport: ProviderTransport,
    locator: ChangeRequestLocator,
    options: CollectOptions,
  ): Promise<ProviderCollectionResult>;
}
