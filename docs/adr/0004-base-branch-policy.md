# ADR 0004: Repository policy is loaded from the trusted base revision

- Status: accepted
- Date: 2026-09-02

## Context

A pull request may modify its own policy file. Evaluating that request with the proposed head policy lets untrusted content weaken checks or grant itself authority.

## Decision

Resolve repository policy from the pull request's exact base revision. The policy source records `trustRoot: base_branch`, path, and immutable revision. A proposed policy change is evaluated by the existing base policy. Service capability ceilings, provider grants, and installation-owner settings remain higher-order limits; repository policy can only reduce authority.

## Consequences

- Policy changes cannot self-approve.
- Evaluations remain reproducible after the base branch moves.
- The system must retain or refetch immutable base content.
- A merge of a policy change affects only later evaluations against the new base revision.
