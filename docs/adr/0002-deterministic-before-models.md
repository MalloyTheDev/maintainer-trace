# ADR 0002: Deterministic analyzers precede model inference

- Status: accepted
- Date: 2026-09-02

## Context

Required checks, paths, ownership, revisions, linked changes, and policy matches are facts or deterministic derivations. Asking a model to rediscover them is less reliable, harder to replay, and more expensive. Some later tasks may benefit from model-generated candidates, but those are not direct facts.

## Decision

Implement and measure deterministic analyzers first. An optional model result must enter as `basis: model`, cite its bounded inputs and model version, expose limitations, and remain distinct from confidence, impact, similarity, coverage, and priority. Models receive no provider credentials, shell, network, or effect tools.

## Consequences

- A useful local and self-hosted core can exist with no model dependency.
- The project gains baselines against which later model assistance can be evaluated.
- Some semantic features arrive later.
- A fluent explanation can never upgrade the status of its underlying evidence.
