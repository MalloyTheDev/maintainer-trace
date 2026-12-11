# ADR 0007: Provider support is earned through recorded conformance, not interfaces

- Status: accepted
- Date: 2026-12-11

## Context

The roadmap promised that GitLab and Forgejo would not be advertised until conformance fixtures pass, but nothing in the repository could tell an adapter that only compiles from one that behaves correctly. Provider responses fail in quiet ways: lists stop early, checks belong to older commits, and permission errors look like empty results. Each of these can make a partial snapshot look complete or a stale check look green.

## Decision

Every forge adapter implements one `ProviderAdapter` interface whose result always carries coverage and omissions per collection, a lossless payload reference per item, and a before-and-after revision check. A shared conformance harness replays recorded responses against the adapter, checks a fixed list of requirements, and checks invariants that hold for every provider. Support level is computed from that report: passing every requirement earns `fixture-conformant`, and only a recorded live verification on top of that earns `supported`. Only supported providers may be advertised.

The GitHub reader is the first adapter. It never follows URLs from `Link` headers and keeps each check's own head SHA so the engine can report stale evidence.

Raw responses are kept in a content-addressed store and referenced by digest and JSON Pointer instead of being copied into the snapshot schema. The `ChangeSnapshot` contract stays unchanged.

## Consequences

- A new provider needs recorded traffic for every requirement before it is anything more than experimental.
- Cassettes are strict about request order, so a reader change that reorders requests means re-recording.
- Live behavior can still drift from recordings. The live verification record is the place where that is checked, and it is required before support is claimed.
- No live GitHub transport, App authentication, or installation token handling is part of this decision. Those arrive with the GitHub App work in M1.
