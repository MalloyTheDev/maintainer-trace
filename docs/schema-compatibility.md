# Schema compatibility

The files in `schemas/` are the interoperability contracts for a change snapshot, a maintainer policy, and a decision trace. `npm run check` validates every JSON document under `examples/` against those contracts, and it validates a decision trace generated from the committed snapshot and policy at a fixed timestamp.

Validation uses `@cfworker/json-schema` for JSON Schema draft 2020-12. The checker loads only the schemas shipped in this repository. It does not fetch schemas from the network and it does not execute code embedded in a schema. `format` is asserted for `date-time` and `uri`. Draft 2020-12 classifies `format` as an annotation unless the implementation asserts it. MaintainerTrace asserts it.

Contracts are checked as JSON documents. Optional fields that are `undefined` in memory are omitted, matching `JSON.stringify`.

## Pre-1.0 rule

`schemaVersion` is the contract identifier. It is currently `0.1.0` for all three documents. The schema `const` and the engine both reject every other value. Unknown versions are not coerced or best-effort parsed.

Before 1.0, breaking changes are allowed. A breaking change must bump `schemaVersion`, say so in the changelog, and describe how a producer should migrate. A change is breaking when any of these are true:

- A document that validated under the previous schema would be rejected.
- A field is added as required, removed, or renamed.
- An existing field's type, enum, or meaning changes.

Adding an optional field that existing documents can omit is not a breaking change for those documents. It still needs a changelog note. During pre-1.0 it does not require a new `schemaVersion`.

## What a valid document does not prove

Schema validity is a shape and version check. It does not establish any of the following:

- Provider authenticity. A valid snapshot is not evidence that GitHub, GitLab, or Forgejo emitted it.
- Honest coverage. `complete` means the document claims the collection was complete. It does not prove the provider returned every page.
- Policy trust. A policy document can validate on its own and still be the wrong trust root for a snapshot. The engine rejects a policy whose `source.revision` differs from the subject `baseSha`.
- Semantic truth of claims inside a decision trace. Verification of digests is a separate runtime check.

## Known engine gaps

The schemas are stricter than `assertInputs` for some constraints, and looser for one. These disagreements are regression-tested so they do not drift silently:

- Additional properties fail the schema. The engine ignores them.
- A revision must match `^[0-9a-fA-F]{40,64}$` in the snapshot schema. The engine accepts any non-empty `baseSha` and `headSha`. The decision-trace subject schema only requires a non-empty string, so a trace built from a non-hex head SHA can still match `decision-trace.schema.json`.
- Duplicate `coverage.omissions` entries fail `uniqueItems`. The engine accepts them.
- An unknown `provider`, check `state`, or file `status`, and a subject `number` below 1, fail the snapshot schema. The engine accepts them. It never treats an unknown check state as a pass.
- A `source.trustRoot` other than `base_branch` fails the policy schema. The engine does not read that field. It checks that `source.revision` is the subject base SHA instead.
- Duplicate thresholds with `possible` above `likely` pass the policy schema, because JSON Schema cannot compare two fields. The engine rejects them.

The engine does reject the defects represented by the negative fixtures: a pull request without `baseSha` and `headSha`, a coverage state outside `complete` | `partial` | `unknown`, and a `schemaVersion` other than `0.1.0`. It also rejects timestamps that lack a timezone offset, empty omission strings, and a policy revision that is not the subject base SHA. Those checks are safety gates. They are not a second copy of the schema.

Negative fixtures live in `examples/invalid/`. A new JSON file under `examples/` must be classified as valid or invalid or `npm run check` fails.
