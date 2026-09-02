export type ForgeProvider = "github" | "gitlab" | "forgejo" | "fixture";

export type CheckState = "pass" | "fail" | "pending" | "cancelled" | "unknown";

export interface RepositoryRef {
  id: string;
  slug: string;
  defaultBranch: string;
}

export interface SubjectRef {
  type: "pull_request" | "merge_request" | "issue";
  id: string;
  number: number;
  title: string;
  body?: string;
  author: string;
  url: string;
  baseSha?: string;
  headSha?: string;
  labels?: string[];
}

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions?: number;
  deletions?: number;
  previousPath?: string;
}

export interface CheckRecord {
  name: string;
  platform?: string;
  state: CheckState;
  headSha: string;
  url?: string;
  completedAt?: string;
}

export interface SignalEvidence {
  locator: string;
  claim: string;
  immutableRef?: string;
}

export interface DeclaredSignal<T> {
  value: T;
  evidence: SignalEvidence[];
}

export interface RelatedChange {
  id: string;
  number: number;
  type: "pull_request" | "merge_request" | "issue";
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  files?: string[];
}

export interface ChangeSnapshot {
  schemaVersion: "0.1.0";
  provider: ForgeProvider;
  repository: RepositoryRef;
  subject: SubjectRef;
  observedAt: string;
  files: ChangedFile[];
  checks: CheckRecord[];
  relatedChanges: RelatedChange[];
  coverage: {
    files: "complete" | "partial" | "unknown";
    checks: "complete" | "partial" | "unknown";
    relatedChanges: "complete" | "partial" | "unknown";
    omissions: string[];
  };
  signals?: {
    apiChange?: DeclaredSignal<boolean | null>;
    regression?: DeclaredSignal<boolean | null>;
    affectedVersions?: DeclaredSignal<string[] | null>;
    reproduction?: DeclaredSignal<"valid" | "invalid" | "missing" | "unknown">;
  };
}

export interface AreaPolicy {
  name: string;
  pathPrefixes: string[];
  owners: string[];
}

export interface RequiredCheckPolicy {
  name: string;
  platform: string;
}

export interface MaintainerPolicy {
  schemaVersion: "0.1.0";
  source: {
    trustRoot: "base_branch";
    path: string;
    revision: string;
  };
  areas: AreaPolicy[];
  requiredChecks: RequiredCheckPolicy[];
  documentationPathPrefixes: string[];
  duplicateThresholds: {
    possible: number;
    likely: number;
  };
  priority: {
    securityLabels: string[];
    highOnFailedRequiredCheck: boolean;
    highOnApiWithoutDocs: boolean;
  };
}

export type EvidenceKind =
  | "snapshot"
  | "changed_file"
  | "check_run"
  | "repository_policy"
  | "related_change"
  | "declared_signal"
  | "derived_metric";

export interface EvidenceSource {
  provider: ForgeProvider | "maintainer-trace";
  repository: string;
  locator: string;
  observedAt: string;
  immutableRef?: string;
}

export interface EvidenceRecord {
  id: string;
  kind: EvidenceKind;
  claim: string;
  source: EvidenceSource;
  data: unknown;
  sensitivity: "public" | "private" | "secret_redacted";
  coverage: "complete" | "partial" | "unknown";
  digest: string;
}

export type FindingOutcome = "pass" | "fail" | "warn" | "unknown" | "info";
export type ConfidenceLevel = "high" | "medium" | "low";

export interface Confidence {
  level: ConfidenceLevel;
  score: number;
  basis: string;
}

export interface ClaimEvidenceEdge {
  evidenceId: string;
  role: "supports" | "contradicts" | "context";
}

export interface Claim {
  id: string;
  predicate: string;
  value: unknown;
  truthStatus: "asserted" | "refuted" | "unknown" | "conflicting";
  basis: "direct" | "deterministic" | "heuristic" | "model" | "human";
  confidence: Confidence;
  impact: {
    level: "high" | "medium" | "low" | "unknown";
    basis: string;
  };
  evidence: ClaimEvidenceEdge[];
  method: {
    analyzerId: string;
    analyzerVersion: string;
    deterministic: boolean;
  };
  coverage: {
    status: "complete" | "partial" | "unknown";
    omissions: string[];
  };
  limitations: string[];
}

export interface Finding {
  id: string;
  ruleId: string;
  title: string;
  outcome: FindingOutcome;
  summary: string;
  claimIds: string[];
  evidence: string[];
  details?: Record<string, unknown>;
  remediation?: string;
}

export interface PriorityReason {
  findingId: string;
  summary: string;
}

export interface DecisionTrace {
  schemaVersion: "0.1.0";
  traceId: string;
  evaluatedAt: string;
  engine: {
    name: "maintainer-trace";
    version: string;
    ruleSet: string;
  };
  subject: SubjectRef & { provider: ForgeProvider; repository: string };
  inputs: {
    snapshotDigest: string;
    policyDigest: string;
  };
  claims: Claim[];
  findings: Finding[];
  reviewPriority: {
    level: "high" | "medium" | "low";
    claimId: string;
    reasons: PriorityReason[];
  };
  evidence: EvidenceRecord[];
  coverage: {
    status: "complete" | "partial" | "unknown";
    omissions: string[];
  };
  limitations: string[];
  integrity: {
    algorithm: "sha256";
    decisionDigest: string;
  };
}
