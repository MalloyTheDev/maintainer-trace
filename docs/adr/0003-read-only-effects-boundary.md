# ADR 0003: Read-only by default with a separate effects boundary

- Status: accepted
- Date: 2026-09-02

## Context

Repository comments, checks, labels, closures, merges, and approvals can consume attention or cause irreversible community harm. Untrusted contribution content can also attempt prompt injection or trigger automation loops.

## Decision

The MVP observes and renders locally. Future provider writes use a narrow publisher credential, transactional outbox, explicit installation opt-in, trusted base-branch policy, idempotency key, fresh-revision precondition, audit receipt, and correction path. Closing, merging, approving, rejecting, and code modification remain disabled until governed separately.

## Consequences

- Initial installation can request minimal read permissions.
- Analysis can be tested without representing a maintainer publicly.
- Provider projection arrives later than local reports.
- Every write path has an explicit reviewable authority chain.
