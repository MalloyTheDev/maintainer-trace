import { hashCanonical } from "./canonical.ts";
import { EvidenceLedger } from "./evidence-ledger.ts";
import type {
  ChangeSnapshot,
  CheckState,
  Claim,
  Confidence,
  DecisionTrace,
  EvidenceRecord,
  EvidenceSource,
  Finding,
  FindingOutcome,
  MaintainerPolicy,
  PriorityReason,
  RelatedChange,
} from "./model.ts";

export const ENGINE_VERSION = "0.1.0-dev";
export const RULE_SET = "core-pr-v0.1.0";

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "for",
  "from",
  "in",
  "of",
  "on",
  "the",
  "to",
  "with",
]);

interface ClaimInput {
  predicate: string;
  value: unknown;
  truthStatus: Claim["truthStatus"];
  basis: Claim["basis"];
  confidence: Confidence;
  impact: Claim["impact"];
  evidence: Claim["evidence"];
  analyzerId: string;
  deterministic: boolean;
  coverage: Claim["coverage"];
  limitations?: string[];
}

function claim(input: ClaimInput): Claim {
  const material = {
    predicate: input.predicate,
    value: input.value,
    truthStatus: input.truthStatus,
    basis: input.basis,
    confidence: input.confidence,
    impact: input.impact,
    evidence: input.evidence,
    method: {
      analyzerId: input.analyzerId,
      analyzerVersion: ENGINE_VERSION,
      deterministic: input.deterministic,
    },
    coverage: input.coverage,
    limitations: input.limitations ?? [],
  };

  return {
    id: `cl-${hashCanonical(material).slice(0, 16)}`,
    ...material,
  };
}

function finding(
  ruleId: string,
  title: string,
  outcome: FindingOutcome,
  summary: string,
  claims: Claim[],
  details?: Record<string, unknown>,
  remediation?: string,
): Finding {
  const evidence = [...new Set(claims.flatMap((item) =>
    item.evidence.map((edge) => edge.evidenceId),
  ))].sort();
  const material = {
    ruleId,
    title,
    outcome,
    summary,
    claimIds: claims.map((item) => item.id).sort(),
    evidence,
    details,
    remediation,
  };

  return {
    id: `fn-${hashCanonical(material).slice(0, 16)}`,
    ...material,
  };
}

function source(
  snapshot: ChangeSnapshot,
  locator: string,
  immutableRef?: string,
): EvidenceSource {
  return {
    provider: snapshot.provider,
    repository: snapshot.repository.slug,
    locator,
    observedAt: snapshot.observedAt,
    ...(immutableRef ? { immutableRef } : {}),
  };
}

function policySource(
  snapshot: ChangeSnapshot,
  policy: MaintainerPolicy,
): EvidenceSource {
  return {
    provider: "maintainer-trace",
    repository: snapshot.repository.slug,
    locator: policy.source.path,
    observedAt: snapshot.observedAt,
    immutableRef: policy.source.revision,
  };
}

function tokenize(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 1 && !STOP_WORDS.has(token)),
  );
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) {
    return 1;
  }

  const intersection = [...left].filter((value) => right.has(value)).length;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : intersection / union;
}

export interface SimilarityResult {
  score: number;
  titleScore: number;
  pathScore: number;
}

export function duplicateSimilarity(
  snapshot: ChangeSnapshot,
  candidate: RelatedChange,
): SimilarityResult {
  const titleScore = jaccard(
    tokenize(snapshot.subject.title),
    tokenize(candidate.title),
  );
  const currentPaths = new Set(snapshot.files.map((file) => file.path));
  const candidatePaths = new Set(candidate.files ?? []);
  const pathScore = candidatePaths.size === 0
    ? 0
    : jaccard(currentPaths, candidatePaths);
  const score = (titleScore * 0.65) + (pathScore * 0.35);

  return {
    score: Number(score.toFixed(4)),
    titleScore: Number(titleScore.toFixed(4)),
    pathScore: Number(pathScore.toFixed(4)),
  };
}

function coverageStatus(snapshot: ChangeSnapshot): Claim["coverage"] {
  const fields = [
    snapshot.coverage.files,
    snapshot.coverage.checks,
    snapshot.coverage.relatedChanges,
  ];
  const status = fields.includes("unknown")
    ? "unknown"
    : fields.includes("partial")
      ? "partial"
      : "complete";

  return { status, omissions: [...snapshot.coverage.omissions] };
}

const RFC3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

function assertIsoDate(value: string, label: string): void {
  if (typeof value !== "string" || !RFC3339_DATE_TIME.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${label} must be an ISO-8601 timestamp`);
  }
}

function assertCoverage(snapshot: ChangeSnapshot): void {
  const coverage = snapshot.coverage;
  const states = ["complete", "partial", "unknown"];
  if (!coverage) {
    throw new Error("Snapshot coverage must use complete, partial, or unknown");
  }
  for (const field of ["files", "checks", "relatedChanges"] as const) {
    if (!states.includes(coverage[field])) {
      throw new Error(`Snapshot coverage.${field} must be complete, partial, or unknown`);
    }
  }
  if (
    !Array.isArray(coverage.omissions)
    || coverage.omissions.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw new Error("Snapshot coverage.omissions must be non-empty strings");
  }
}

export function assertInputs(
  snapshot: ChangeSnapshot,
  policy: MaintainerPolicy,
): void {
  if (snapshot.schemaVersion !== "0.1.0") {
    throw new Error(`Unsupported snapshot schema: ${snapshot.schemaVersion}`);
  }
  if (policy.schemaVersion !== "0.1.0") {
    throw new Error(`Unsupported policy schema: ${policy.schemaVersion}`);
  }
  assertIsoDate(snapshot.observedAt, "snapshot.observedAt");
  if (!snapshot.repository?.slug || !snapshot.subject?.id) {
    throw new Error("Snapshot repository and subject identifiers are required");
  }
  if (
    !Array.isArray(snapshot.files) || !Array.isArray(snapshot.checks) || !Array.isArray(snapshot.relatedChanges)
  ) {
    throw new Error("Snapshot files, checks, and relatedChanges must be arrays");
  }
  assertCoverage(snapshot);
  if (
    snapshot.subject.type !== "issue"
    && (!snapshot.subject.baseSha || !snapshot.subject.headSha)
  ) {
    throw new Error("Change requests must be bound to baseSha and headSha");
  }
  if (
    snapshot.subject.baseSha
    && policy.source.revision !== snapshot.subject.baseSha
  ) {
    throw new Error(
      "Policy revision must equal the subject baseSha; proposed head policy is not trusted",
    );
  }
  const { possible, likely } = policy.duplicateThresholds;
  if (possible < 0 || likely > 1 || possible > likely) {
    throw new Error("Duplicate thresholds must satisfy 0 <= possible <= likely <= 1");
  }
}

function decisionMaterial(trace: DecisionTrace): Omit<
  DecisionTrace,
  "traceId" | "evaluatedAt" | "integrity"
> {
  const { traceId: _traceId, evaluatedAt: _evaluatedAt, integrity: _integrity, ...material } = trace;
  return material;
}

export function verifyDecisionTrace(trace: DecisionTrace): string[] {
  const errors: string[] = [];
  const evidenceById = new Map(trace.evidence.map((item) => [item.id, item]));
  const claimsById = new Map(trace.claims.map((item) => [item.id, item]));
  const findingsById = new Map(trace.findings.map((item) => [item.id, item]));

  if (evidenceById.size !== trace.evidence.length) {
    errors.push("Evidence identifiers are not unique");
  }
  if (claimsById.size !== trace.claims.length) {
    errors.push("Claim identifiers are not unique");
  }
  if (findingsById.size !== trace.findings.length) {
    errors.push("Finding identifiers are not unique");
  }

  for (const evidence of trace.evidence) {
    const { id: _id, digest: _digest, ...material } = evidence;
    if (hashCanonical(material) !== evidence.digest) {
      errors.push(`Evidence ${evidence.id} has an invalid digest`);
    }
  }

  for (const item of trace.claims) {
    const { id: _id, ...material } = item;
    if (item.id !== `cl-${hashCanonical(material).slice(0, 16)}`) {
      errors.push(`Claim ${item.id} has an invalid identifier`);
    }
    if (item.evidence.length === 0) {
      errors.push(`Claim ${item.id} has no evidence`);
    }
    for (const edge of item.evidence) {
      if (!evidenceById.has(edge.evidenceId)) {
        errors.push(`Claim ${item.id} references missing evidence ${edge.evidenceId}`);
      }
    }
  }

  for (const item of trace.findings) {
    const { id: _id, ...material } = item;
    if (item.id !== `fn-${hashCanonical(material).slice(0, 16)}`) {
      errors.push(`Finding ${item.id} has an invalid identifier`);
    }
    if (item.claimIds.length === 0 || item.evidence.length === 0) {
      errors.push(`Finding ${item.id} is not auditable`);
    }
    for (const claimId of item.claimIds) {
      if (!claimsById.has(claimId)) {
        errors.push(`Finding ${item.id} references missing claim ${claimId}`);
      }
    }
    for (const evidenceId of item.evidence) {
      if (!evidenceById.has(evidenceId)) {
        errors.push(`Finding ${item.id} references missing evidence ${evidenceId}`);
      }
    }
  }

  if (!claimsById.has(trace.reviewPriority.claimId)) {
    errors.push("Review priority references a missing claim");
  }
  for (const reason of trace.reviewPriority.reasons) {
    if (!findingsById.has(reason.findingId)) {
      errors.push(`Priority references missing finding ${reason.findingId}`);
    }
  }

  const expectedDigest = hashCanonical(decisionMaterial(trace));
  if (trace.integrity.algorithm !== "sha256") {
    errors.push(`Unsupported integrity algorithm ${trace.integrity.algorithm}`);
  }
  if (expectedDigest !== trace.integrity.decisionDigest) {
    errors.push("Decision digest does not match trace contents");
  }
  if (trace.traceId !== `mt-${expectedDigest.slice(0, 20)}`) {
    errors.push("Trace identifier does not match decision digest");
  }

  return errors;
}

/** Order used to pick the deciding record among current-head checks: higher is worse. */
const CHECK_SEVERITY: Readonly<Record<CheckState, number>> = {
  pass: 0,
  unknown: 1,
  pending: 2,
  cancelled: 3,
  fail: 4,
};

/** A state outside the contract ranks as unknown, so it cannot lose to a pass. */
function checkSeverity(state: CheckState): number {
  return Object.hasOwn(CHECK_SEVERITY, state) ? CHECK_SEVERITY[state] : CHECK_SEVERITY.unknown;
}

export function evaluate(
  snapshot: ChangeSnapshot,
  policy: MaintainerPolicy,
  evaluatedAt = new Date().toISOString(),
): DecisionTrace {
  assertInputs(snapshot, policy);
  assertIsoDate(evaluatedAt, "evaluatedAt");

  const ledger = new EvidenceLedger();
  const claims: Claim[] = [];
  const findings: Finding[] = [];
  const limitations = new Set(snapshot.coverage.omissions);
  const subjectRef = snapshot.subject.headSha ?? snapshot.subject.baseSha;

  const snapshotEvidence = ledger.add(
    "snapshot",
    "Normalized subject snapshot used by this evaluation",
    source(snapshot, `subject:${snapshot.subject.id}`, subjectRef),
    {
      fileCount: snapshot.files.length,
      checkCount: snapshot.checks.length,
      relatedChangeCount: snapshot.relatedChanges.length,
      coverage: snapshot.coverage,
      baseSha: snapshot.subject.baseSha,
      headSha: snapshot.subject.headSha,
    },
    coverageStatus(snapshot).status,
  );
  const policyEvidence = ledger.add(
    "repository_policy",
    "Maintainer policy loaded from the trusted base revision",
    policySource(snapshot, policy),
    policy,
  );

  for (const area of policy.areas) {
    const matched = snapshot.files.filter((file) =>
      area.pathPrefixes.some((prefix) => file.path.startsWith(prefix))
    );
    if (matched.length === 0) {
      continue;
    }
    const changedEvidence = ledger.add(
      "changed_file",
      `Changed paths match the ${area.name} ownership policy`,
      source(snapshot, "changed-files", snapshot.subject.headSha),
      { area, paths: matched.map((file) => file.path).sort() },
      snapshot.coverage.files,
    );
    const areaClaim = claim({
      predicate: "change.touches_area",
      value: {
        area: area.name,
        owners: area.owners,
        paths: matched.map((file) => file.path).sort(),
      },
      truthStatus: "asserted",
      basis: "deterministic",
      confidence: { level: "high", score: 1, basis: "Exact configured path-prefix match" },
      impact: { level: "medium", basis: "Ownership routing signal; not a risk judgment" },
      evidence: [
        { evidenceId: changedEvidence, role: "supports" },
        { evidenceId: policyEvidence, role: "context" },
      ],
      analyzerId: "changed-areas",
      deterministic: true,
      coverage: {
        status: snapshot.coverage.files,
        omissions: snapshot.coverage.files === "complete"
          ? []
          : ["Changed-file coverage is not complete"],
      },
    });
    claims.push(areaClaim);
    findings.push(finding(
      "changed-areas",
      `Touches ${area.name}`,
      "info",
      `${matched.length} changed path(s); configured owners: ${area.owners.join(", ") || "none"}.`,
      [areaClaim],
      { paths: matched.map((file) => file.path).sort(), owners: area.owners },
    ));
  }

  const failedRequiredFindings: Finding[] = [];
  const unknownRequiredFindings: Finding[] = [];
  for (const requirement of policy.requiredChecks) {
    const candidates = snapshot.checks.filter((check) =>
      check.name === requirement.name && check.platform === requirement.platform
    );
    const current = candidates.filter((check) => check.headSha === snapshot.subject.headSha);
    // Several current-head records can share a name, for example the same job in
    // two workflows or a status context named like a check run. The worst one
    // decides, so a passing record can never hide a failing or unfinished one.
    const matching = current.length > 0
      ? current.reduce((worst, check) => checkSeverity(check.state) > checkSeverity(worst.state) ? check : worst)
      : candidates[0];
    if (current.length > 1 && new Set(current.map((check) => check.state)).size > 1) {
      limitations.add(`Conflicting check records for ${requirement.name} (${requirement.platform}); the worst state was used`);
    }
    let state: string = matching?.state ?? "unknown";
    let outcome: FindingOutcome = "unknown";
    let summary: string;
    let truthStatus: Claim["truthStatus"] = "unknown";
    let evidenceId = snapshotEvidence;

    if (!matching) {
      summary = `${requirement.platform} has no matching provider-reported check in the snapshot.`;
    } else {
      evidenceId = ledger.add(
        "check_run",
        `Provider-reported result for ${matching.name} on ${matching.platform}`,
        source(snapshot, matching.url ?? `check:${matching.name}`, matching.headSha),
        matching,
      );
      if (matching.headSha !== snapshot.subject.headSha) {
        state = "stale";
        summary = `${requirement.platform} reported ${matching.state}, but for a different head SHA.`;
        limitations.add(`Stale check evidence for ${matching.name} (${matching.platform})`);
      } else if (matching.state === "pass") {
        outcome = "pass";
        truthStatus = "asserted";
        summary = `${requirement.platform} passed on the evaluated head SHA.`;
      } else if (matching.state === "fail") {
        outcome = "fail";
        truthStatus = "refuted";
        summary = `${requirement.platform} failed on the evaluated head SHA.`;
      } else {
        summary = `${requirement.platform} is ${matching.state} on the evaluated head SHA.`;
      }
    }

    const checkClaim = claim({
      predicate: "ci.required_check_passed",
      value: { ...requirement, state, headSha: matching?.headSha ?? null },
      truthStatus,
      basis: "direct",
      confidence: {
        level: "high",
        score: 1,
        basis: matching ? "Direct provider check record" : "Deterministic absence in bounded snapshot",
      },
      impact: {
        level: outcome === "fail" ? "high" : outcome === "unknown" ? "unknown" : "low",
        basis: "Repository-configured required check",
      },
      evidence: [
        { evidenceId, role: "supports" },
        { evidenceId: policyEvidence, role: "context" },
      ],
      analyzerId: "required-checks",
      deterministic: true,
      coverage: {
        status: snapshot.coverage.checks,
        omissions: snapshot.coverage.checks === "complete"
          ? []
          : ["Provider check coverage is not complete"],
      },
    });
    claims.push(checkClaim);
    const checkFinding = finding(
      "required-checks",
      `${requirement.platform} checks`,
      outcome,
      summary,
      [checkClaim],
      { check: requirement.name, platform: requirement.platform, state },
    );
    findings.push(checkFinding);
    if (outcome === "fail") failedRequiredFindings.push(checkFinding);
    if (outcome === "unknown") unknownRequiredFindings.push(checkFinding);
  }

  const apiSignal = snapshot.signals?.apiChange;
  let apiDocsFinding: Finding | undefined;
  if (apiSignal) {
    const signalEvidence = apiSignal.evidence.map((item) => ledger.add(
      "declared_signal",
      item.claim,
      source(snapshot, item.locator, item.immutableRef ?? snapshot.subject.headSha),
      { signal: "apiChange", value: apiSignal.value },
    ));
    if (signalEvidence.length === 0) {
      signalEvidence.push(snapshotEvidence);
      limitations.add("The API-change signal supplied no source-level evidence");
    }
    const apiClaim = claim({
      predicate: "api.surface_changed",
      value: apiSignal.value,
      truthStatus: apiSignal.value === true
        ? "asserted"
        : apiSignal.value === false
          ? "refuted"
          : "unknown",
      basis: "direct",
      confidence: {
        level: apiSignal.evidence.length > 0 ? "high" : "low",
        score: apiSignal.evidence.length > 0 ? 0.95 : 0.3,
        basis: apiSignal.evidence.length > 0
          ? "Explicit adapter/analyzer signal with source locator"
          : "Signal has no source locator",
      },
      impact: {
        level: apiSignal.value === true ? "high" : apiSignal.value === false ? "low" : "unknown",
        basis: "Public API surface changes can require compatibility and documentation review",
      },
      evidence: signalEvidence.map((evidenceId) => ({ evidenceId, role: "supports" })),
      analyzerId: "api-signal",
      deterministic: true,
      coverage: { status: "complete", omissions: [] },
      limitations: ["This prototype consumes a declared API-surface signal; it does not prove compatibility."],
    });
    claims.push(apiClaim);
    findings.push(finding(
      "api-signal",
      "API surface",
      apiSignal.value === null ? "unknown" : "info",
      apiSignal.value === true
        ? "A sourced analyzer signal reports a public API surface change."
        : apiSignal.value === false
          ? "The supplied analyzer signal reports no public API surface change."
          : "API surface impact was not determined.",
      [apiClaim],
      { changed: apiSignal.value },
    ));

    if (apiSignal.value === true) {
      const docsPaths = snapshot.files
        .map((file) => file.path)
        .filter((path) => policy.documentationPathPrefixes.some((prefix) => path.startsWith(prefix)));
      const docsEvidence = ledger.add(
        docsPaths.length > 0 ? "changed_file" : "snapshot",
        docsPaths.length > 0
          ? "Changed paths include configured documentation paths"
          : "No configured documentation path appears in the changed-file snapshot",
        source(snapshot, "changed-files", snapshot.subject.headSha),
        { documentationPathPrefixes: policy.documentationPathPrefixes, docsPaths },
        snapshot.coverage.files,
      );
      const docsKnown = snapshot.coverage.files === "complete";
      const docsClaim = claim({
        predicate: "documentation.required_change_present",
        value: docsPaths,
        truthStatus: docsPaths.length > 0 ? "asserted" : docsKnown ? "refuted" : "unknown",
        basis: "deterministic",
        confidence: {
          level: docsKnown || docsPaths.length > 0 ? "high" : "medium",
          score: docsKnown || docsPaths.length > 0 ? 1 : 0.65,
          basis: "Exact path-policy match over the available changed-file snapshot",
        },
        impact: { level: "high", basis: "API-change documentation policy" },
        evidence: [
          { evidenceId: docsEvidence, role: "supports" },
          { evidenceId: policyEvidence, role: "context" },
          ...signalEvidence.map((evidenceId) => ({ evidenceId, role: "context" as const })),
        ],
        analyzerId: "docs-policy",
        deterministic: true,
        coverage: {
          status: snapshot.coverage.files,
          omissions: docsKnown ? [] : ["Changed-file coverage is not complete"],
        },
      });
      claims.push(docsClaim);
      apiDocsFinding = finding(
        "docs-policy",
        "Documentation",
        docsPaths.length > 0 ? "pass" : docsKnown ? "fail" : "unknown",
        docsPaths.length > 0
          ? `Documentation changed: ${docsPaths.join(", ")}.`
          : docsKnown
            ? "Documentation is required by policy for this API change, but no configured documentation path changed."
            : "Documentation presence is unknown because changed-file coverage is incomplete.",
        [docsClaim, apiClaim],
        { documentationPaths: docsPaths },
        docsPaths.length === 0
          ? "Update a configured documentation or changelog path, or document why no update is required."
          : undefined,
      );
      findings.push(apiDocsFinding);
    }
  } else {
    limitations.add("No API-surface analyzer signal was supplied");
    const apiClaim = claim({
      predicate: "api.surface_changed",
      value: null,
      truthStatus: "unknown",
      basis: "deterministic",
      confidence: { level: "high", score: 1, basis: "Signal absence is directly observable" },
      impact: { level: "unknown", basis: "No language-specific API analyzer ran" },
      evidence: [{ evidenceId: snapshotEvidence, role: "supports" }],
      analyzerId: "api-signal",
      deterministic: true,
      coverage: { status: "unknown", omissions: ["No API-surface signal supplied"] },
    });
    claims.push(apiClaim);
    findings.push(finding(
      "api-signal",
      "API surface",
      "unknown",
      "Not evaluated: no language-specific or declared API-surface signal was supplied.",
      [apiClaim],
    ));
  }

  const scoredCandidates = snapshot.relatedChanges
    .map((candidate) => ({ candidate, similarity: duplicateSimilarity(snapshot, candidate) }))
    .sort((left, right) => right.similarity.score - left.similarity.score);
  const topCandidate = scoredCandidates[0];
  let duplicateFinding: Finding | undefined;
  if (topCandidate && topCandidate.similarity.score >= policy.duplicateThresholds.possible) {
    const relatedEvidence = ledger.add(
      "related_change",
      `Candidate ${topCandidate.candidate.type} #${topCandidate.candidate.number} was included in related-work retrieval`,
      source(snapshot, topCandidate.candidate.url),
      topCandidate.candidate,
      snapshot.coverage.relatedChanges,
    );
    const metricEvidence = ledger.add(
      "derived_metric",
      "Deterministic title/path similarity; this score is not a probability",
      {
        provider: "maintainer-trace",
        repository: snapshot.repository.slug,
        locator: "analyzer:duplicate-similarity@0.1.0",
        observedAt: snapshot.observedAt,
        immutableRef: snapshot.subject.headSha,
      },
      {
        candidateId: topCandidate.candidate.id,
        ...topCandidate.similarity,
        weights: { title: 0.65, paths: 0.35 },
        thresholds: policy.duplicateThresholds,
      },
      snapshot.coverage.relatedChanges,
    );
    const duplicateClaim = claim({
      predicate: "change.duplicate_candidate",
      value: {
        id: topCandidate.candidate.id,
        number: topCandidate.candidate.number,
        url: topCandidate.candidate.url,
        similarity: topCandidate.similarity.score,
      },
      truthStatus: "asserted",
      basis: "heuristic",
      confidence: {
        level: topCandidate.similarity.score >= policy.duplicateThresholds.likely ? "high" : "medium",
        score: topCandidate.similarity.score,
        basis: "Uncalibrated weighted Jaccard similarity, not duplicate probability",
      },
      impact: { level: "medium", basis: "Potentially duplicated review effort" },
      evidence: [
        { evidenceId: relatedEvidence, role: "supports" },
        { evidenceId: metricEvidence, role: "supports" },
        { evidenceId: snapshotEvidence, role: "context" },
        { evidenceId: policyEvidence, role: "context" },
      ],
      analyzerId: "duplicate-similarity",
      deterministic: true,
      coverage: {
        status: snapshot.coverage.relatedChanges,
        omissions: snapshot.coverage.relatedChanges === "complete"
          ? []
          : ["Related-change retrieval coverage is not complete"],
      },
      limitations: ["Similarity is not calibrated as a probability and does not prove duplication."],
    });
    claims.push(duplicateClaim);
    duplicateFinding = finding(
      "duplicate-similarity",
      "Possible duplicate",
      "warn",
      `${topCandidate.candidate.type} #${topCandidate.candidate.number} scored ${topCandidate.similarity.score.toFixed(2)} similarity (not probability).`,
      [duplicateClaim],
      {
        candidate: topCandidate.candidate,
        similarity: topCandidate.similarity,
      },
      "Compare intent and implementation before spending a full review cycle; never auto-close from this signal.",
    );
    findings.push(duplicateFinding);
  }
  limitations.add("Duplicate similarity is an uncalibrated retrieval heuristic, not a probability.");
  limitations.add("No contributor code is executed by this prototype.");

  const priorityReasons: PriorityReason[] = [];
  let priority: "high" | "medium" | "low" = "low";
  if (policy.priority.highOnFailedRequiredCheck) {
    for (const item of failedRequiredFindings) {
      priority = "high";
      priorityReasons.push({ findingId: item.id, summary: "A required check failed." });
    }
  }
  const securityLabels = new Set(policy.priority.securityLabels.map((label) => label.toLowerCase()));
  const matchingSecurityLabel = (snapshot.subject.labels ?? []).find((label) =>
    securityLabels.has(label.toLowerCase())
  );
  if (matchingSecurityLabel) {
    const labelEvidence = ledger.add(
      "snapshot",
      `Subject carries configured security label ${matchingSecurityLabel}`,
      source(snapshot, `subject:${snapshot.subject.id}`, subjectRef),
      { label: matchingSecurityLabel },
    );
    const securityClaim = claim({
      predicate: "review.security_label_present",
      value: matchingSecurityLabel,
      truthStatus: "asserted",
      basis: "direct",
      confidence: { level: "high", score: 1, basis: "Exact normalized label match" },
      impact: { level: "high", basis: "Repository policy marks this label as security-sensitive" },
      evidence: [
        { evidenceId: labelEvidence, role: "supports" },
        { evidenceId: policyEvidence, role: "context" },
      ],
      analyzerId: "priority-policy",
      deterministic: true,
      coverage: { status: "complete", omissions: [] },
    });
    claims.push(securityClaim);
    const securityFinding = finding(
      "priority-policy",
      "Security-sensitive label",
      "warn",
      `Configured security label present: ${matchingSecurityLabel}.`,
      [securityClaim],
    );
    findings.push(securityFinding);
    priority = "high";
    priorityReasons.push({ findingId: securityFinding.id, summary: "A configured security label is present." });
  }
  if (
    policy.priority.highOnApiWithoutDocs
    && apiDocsFinding?.outcome === "fail"
  ) {
    priority = "high";
    priorityReasons.push({ findingId: apiDocsFinding.id, summary: "A sourced API change is missing required documentation." });
  }
  if (priority !== "high" && unknownRequiredFindings.length > 0) {
    priority = "medium";
    for (const item of unknownRequiredFindings) {
      priorityReasons.push({ findingId: item.id, summary: "A required check is unknown or stale." });
    }
  }
  if (priority === "low" && duplicateFinding) {
    priority = "medium";
    priorityReasons.push({ findingId: duplicateFinding.id, summary: "A duplicate candidate merits comparison." });
  }
  if (priorityReasons.length === 0) {
    const baselineClaim = claim({
      predicate: "review.priority_baseline",
      value: "low",
      truthStatus: "asserted",
      basis: "deterministic",
      confidence: { level: "high", score: 1, basis: "No higher-priority policy rule matched" },
      impact: { level: "low", basis: "Policy baseline" },
      evidence: [{ evidenceId: policyEvidence, role: "supports" }],
      analyzerId: "priority-policy",
      deterministic: true,
      coverage: coverageStatus(snapshot),
    });
    claims.push(baselineClaim);
    const baselineFinding = finding(
      "priority-policy",
      "Priority baseline",
      "info",
      "No configured high- or medium-priority rule matched.",
      [baselineClaim],
    );
    findings.push(baselineFinding);
    priorityReasons.push({ findingId: baselineFinding.id, summary: "No higher-priority policy rule matched." });
  }

  const priorityEvidence = [
    { evidenceId: policyEvidence, role: "supports" as const },
    ...priorityReasons.flatMap((reason) => {
      const item = findings.find((candidate) => candidate.id === reason.findingId);
      return (item?.evidence ?? []).map((evidenceId) => ({ evidenceId, role: "context" as const }));
    }),
  ];
  const priorityClaim = claim({
    predicate: "review.priority",
    value: { level: priority, reasons: priorityReasons },
    truthStatus: "asserted",
    basis: "deterministic",
    confidence: { level: "high", score: 1, basis: "Deterministic repository policy evaluation" },
    impact: { level: priority, basis: "Attention routing only; not merge safety or defect severity" },
    evidence: [...new Map(priorityEvidence.map((edge) => [edge.evidenceId, edge])).values()],
    analyzerId: "priority-policy",
    deterministic: true,
    coverage: coverageStatus(snapshot),
  });
  claims.push(priorityClaim);

  const material = {
    schemaVersion: "0.1.0" as const,
    engine: {
      name: "maintainer-trace" as const,
      version: ENGINE_VERSION,
      ruleSet: RULE_SET,
    },
    subject: {
      ...snapshot.subject,
      provider: snapshot.provider,
      repository: snapshot.repository.slug,
    },
    inputs: {
      snapshotDigest: hashCanonical(snapshot),
      policyDigest: hashCanonical(policy),
    },
    claims: [...claims].sort((left, right) => left.id.localeCompare(right.id)),
    findings: [...findings].sort((left, right) => left.id.localeCompare(right.id)),
    reviewPriority: {
      level: priority,
      claimId: priorityClaim.id,
      reasons: priorityReasons,
    },
    evidence: ledger.records(),
    coverage: coverageStatus(snapshot),
    limitations: [...limitations].sort(),
  };
  const decisionDigest = hashCanonical(material);
  const trace: DecisionTrace = {
    ...material,
    traceId: `mt-${decisionDigest.slice(0, 20)}`,
    evaluatedAt,
    integrity: { algorithm: "sha256", decisionDigest },
  };
  const errors = verifyDecisionTrace(trace);
  if (errors.length > 0) {
    throw new Error(`Generated invalid decision trace: ${errors.join("; ")}`);
  }
  return trace;
}
