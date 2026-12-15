# Evidence and claim model

## Goal

A maintainer must be able to walk backward from an attention-priority reason to a finding, claim, evidence record, exact repository revision, and collection method.

The current `DecisionTrace` is a compact prototype of that chain. It is not yet a signed attestation.

## Evidence

An evidence record contains:

- A content-derived identifier.
- A kind such as `changed_file`, `check_run`, or `repository_policy`.
- A bounded factual claim describing what the record contains.
- Provider, repository, locator, observation time, and immutable revision when available.
- Public/private/redacted sensitivity.
- Complete/partial/unknown coverage.
- Canonicalized data and a SHA-256 digest.

The digest detects mutation of the serialized trace. It does not prove that a provider originally emitted the data. Schema validation is the same kind of limit: a document can match `schemas/` and still be unauthenticated, incomplete in fact, or the wrong policy for that base revision. Authenticity will require a stored, verified webhook receipt or authenticated API observation, then optional signed bundles. See [schema compatibility](schema-compatibility.md).

## Claims

A claim separates the conclusion from its supporting artifacts.

| Field | Meaning |
|---|---|
| `truthStatus` | `asserted`, `refuted`, `unknown`, or `conflicting` |
| `basis` | `direct`, `deterministic`, `heuristic`, `model`, or `human` |
| `confidence` | Confidence in this particular claim and method, not overall PR quality |
| `impact` | Potential review consequence, separate from confidence |
| `evidence` | Support, contradiction, and context edges |
| `method` | Analyzer identity, version, and determinism |
| `coverage` | Completeness plus specific omissions |
| `limitations` | Conditions under which the claim must not be generalized |

Model inference is intentionally one basis among several. It cannot silently become a direct fact.

## Findings and priority

A finding is a presentation object backed by one or more claims. Review priority is a repository-specific policy result backed by findings.

Priority does not mean:

- defect severity;
- exploitability;
- merge safety;
- contributor trustworthiness;
- probability that a change is correct.

It means only that configured signals route the item ahead of or behind other work.

## Similarity is not probability

The scaffold's duplicate candidate score is a weighted Jaccard similarity:

```text
similarity = 0.65 * title-token Jaccard + 0.35 * changed-path Jaccard
```

A value of `0.87` means the configured features produced `0.87` similarity. It does not mean an 87% chance that two changes are duplicates. Probability language requires calibration against representative, held-out, maintainer-labeled outcomes.

## Unknown and partial states

Absence of a record is only strong evidence when the input collection is known complete. For example:

- Complete check collection plus no macOS result: macOS is `UNKNOWN` because the required check did not run or was not reported.
- Partial changed-file collection plus no docs path: documentation is `UNKNOWN`, not missing.
- A passing check bound to another head SHA: the current result is `UNKNOWN` or stale, never pass.
- No API analyzer: API impact is `UNKNOWN`, not false.

## Replay identity

The decision digest covers the subject, snapshot digest, policy digest, claims, findings, evidence, coverage, and limitations. Runtime evaluation time is excluded. Identical inputs and engine/rule versions therefore produce the same `traceId` even when replayed later.

The verifier checks:

- evidence content digests;
- content-derived claim and finding identifiers;
- evidence and claim references;
- review-priority references;
- the overall decision digest and trace identifier.

## Future bundle format

A later export bundle should include:

- raw authenticated receipt metadata;
- immutable snapshots and coverage manifests;
- analyzer artifacts and versions;
- effective configuration and policy;
- claims, findings, decisions, and effects;
- a hash manifest;
- optional DSSE/in-toto signatures.

W3C PROV is a useful interchange mapping: evidence maps to entities, analyzer and policy runs to activities, and providers, builds, models, and humans to agents. The operational database does not need to store RDF.
