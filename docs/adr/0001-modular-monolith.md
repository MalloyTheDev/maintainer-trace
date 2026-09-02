# ADR 0001: Start with a modular monolith

- Status: accepted
- Date: 2026-09-02

## Context

The hard early problems are evidence semantics, provider completeness, event ordering, trust boundaries, and maintainer usefulness. Splitting these into network services would add deployment and consistency failure modes before their contracts are stable.

## Decision

Build the first deployable system as a modular monolith with asynchronous workers, PostgreSQL, and content-addressed blob storage. Enforce package boundaries between ingress, providers, analysis, evidence, policy, reporting, identity, and effects. Run credential-owning and effects work in separately permissioned processes where practical.

## Consequences

- Local development, transactions, migrations, and replay stay simple.
- Module APIs can become service contracts later if load or isolation measurements justify it.
- The repository must test import and credential boundaries because process topology alone will not enforce them.
- Kubernetes and a dedicated vector database are deferred.
