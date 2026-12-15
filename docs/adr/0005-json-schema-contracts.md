# ADR 0005: Validate published contracts with a small JSON Schema interpreter

- Status: accepted
- Date: 2026-12-11

## Context

The M0 schemas described the snapshot, policy, and decision trace, but CI never checked a document against them. A producer could drift from the published contract without a failing build. The repository also had no written rule for how pre-1.0 schema changes stay compatible.

The threat model treats supply-chain compromise as a primary risk and calls for minimal dependencies. A validator that compiles untrusted schemas into JavaScript would be a poor fit, because schema documents are data and must not become code.

## Decision

Validate the published contracts with `@cfworker/json-schema` (JSON Schema draft 2020-12). It is the only direct runtime dependency, and it has no transitive dependencies. It interprets schemas instead of generating executable code. The checker loads only the schemas in `schemas/`.

`format` is asserted. `schemaVersion` stays the compatibility boundary. The pre-1.0 change rule, the negative fixtures, and the limits of schema validity are recorded in [schema compatibility](../schema-compatibility.md).

Ajv was not selected. It is a widely reviewed validator, but it compiles schemas with runtime code generation and pulls in several transitive packages. That cost is unnecessary for three trusted, repository-local schemas.

## Consequences

- `npm run check` fails when a committed fixture or the generated decision trace drifts from its schema.
- Negative fixtures lock the intended failure for missing revision bindings, invalid coverage, and an unsupported schema version.
- Schema validity remains a structural check. Authenticity, coverage honesty, and base-branch policy trust stay runtime evidence rules.
- Some lexical constraints are enforced only by the schema. Those gaps are tested until the engine takes them on deliberately.
- Adding the dependency changes the previous zero-dependency scaffold. Further dependencies still need the same trust and maintenance explanation.
