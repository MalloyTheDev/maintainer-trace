# Maintainer-intelligence landscape

Research date: 2026-09-02. This is a product and technical landscape, not legal, trademark, or investment advice.

## Executive finding

The pain is real, but “AI triage for repositories” is not an empty category. The credible product wedge is a forge-neutral, replayable evidence and decision-trace layer that makes every routing conclusion inspectable. MaintainerTrace should integrate deterministic tools and existing provider facts before it introduces model inference.

The product should measure saved maintainer time, candidate precision, abstention quality, override rate, and coverage honesty. It should not optimize comment volume or autonomous actions.

## Problem evidence

GitHub describes an “Eternal September” in which contribution creation became dramatically cheaper while review remained a human bottleneck. GitHub reported monthly merged pull requests rising from roughly 25 million in January 2023 to more than 90 million in 2026. It responded with repository and organization pull-request limits, duplicate detection, and controls for agent-created issues. These are direct signals that provider-level volume and noise controls have become product requirements, not a hypothetical future.

The kernel and curl communities supply the longer-running operational lesson: maintainers need usable reports, reproducible behavior, bounded scope, and respect for scarce review capacity. A contribution being human- or machine-authored is less useful than evidence about whether it is understandable, tested, current, and aligned with project policy.

Primary sources:

- [GitHub: Welcome to the Eternal September of open source](https://github.blog/open-source/maintainers/welcome-to-the-eternal-september-of-open-source-heres-what-we-plan-to-do-for-maintainers/)
- [GitHub: How pull request limits are cutting down the noise](https://github.blog/open-source/maintainers/how-pull-request-limits-are-cutting-down-the-noise/)
- [GitHub: Organization-level pull request limits](https://github.blog/changelog/2026-08-06-set-pull-request-limits-at-the-organization-level/)
- [GitHub: Duplicate detection and issue-fields MCP support](https://github.blog/changelog/2026-06-18-duplicate-detection-and-issue-fields-mcp-support-for-github-issues/)
- [GitHub: Agent automation controls in Issues](https://github.blog/changelog/2026-07-23-agent-automation-controls-in-github-issues-in-public-preview/)
- [Linux kernel: Reporting issues](https://docs.kernel.org/admin-guide/reporting-issues.html)
- [curl: Bug bounty and security process](https://curl.se/docs/bugbounty.html)

## Existing solution map

| Segment | Examples | What it already does | Implication |
|---|---|---|---|
| Provider-native | GitHub duplicate detection, Copilot review, issue automation controls, PR limits | Reduces volume and surfaces repository-native signals | Do not rebuild generic provider UI or claim the category is new |
| Maintainer agents | Google Oscar/Gaby | Applies deterministic tools and LLMs to maintainer toil, including issue context | Treat Oscar as the closest conceptual analog and differentiate at the evidence protocol |
| PR review bots | PR-Agent, Reviewpad, commercial reviewers | Summaries, suggestions, policy checks, comments | Avoid becoming another prose-review bot |
| Forge-native AI | GitLab Duo | Review and workflow assistance in GitLab | Provider neutrality must be demonstrated through conformance, not an interface name |
| Project automation | Rust Triagebot, Kubernetes Prow | Deterministic routing, labels, commands, merge workflows | Reuse the lesson that policy must be explicit and repository-owned |
| Security policy | OpenSSF Minder, OpenSSF Scorecard | Repository posture and policy facts | Consume or cite these facts rather than inventing a parallel security score |
| Supply-chain attestations | in-toto, DSSE, SLSA | Signed provenance and verifiable statements | Design a compatible export path; a local content hash alone is not authenticity |

Selected primary project references:

- [Google Oscar](https://github.com/golang/oscar)
- [PR-Agent](https://github.com/qodo-ai/pr-agent)
- [Reviewpad](https://github.com/reviewpad/reviewpad)
- [Rust Triagebot](https://github.com/rust-lang/triagebot)
- [Kubernetes Prow](https://github.com/kubernetes-sigs/prow)
- [OpenSSF Minder](https://github.com/stacklok/minder)
- [OpenSSF Scorecard](https://github.com/ossf/scorecard)
- [in-toto Attestation Framework](https://github.com/in-toto/attestation)
- [GitLab Duo code review](https://docs.gitlab.com/user/project/merge_requests/duo_in_merge_requests/)

## Closest analog: Oscar

Google's Oscar project explicitly frames its mission as automating maintainer toil rather than writing code. Its Gaby application combines deterministic analysis with language models and issue/PR history. That validates the problem and invalidates any claim that MaintainerTrace invented the philosophy.

MaintainerTrace's proposed differentiation is narrower:

1. A provider-neutral snapshot, evidence, claim, finding, and policy-decision contract.
2. Content-addressed records and replay identity bound to immutable revisions.
3. First-class unknown, partial, conflicting, and stale states.
4. Separate confidence, impact, similarity, coverage, and attention priority.
5. A read-only observation plane separated from any future effects plane.
6. Exportable traces that other bots, dashboards, and maintainers can inspect.

That distinction remains a hypothesis until maintainers prefer these traces in real evaluation sessions.

## Product principles

- Protect attention, not contribution incumbency.
- Evaluate evidence quality and project fit, not presumed AI authorship.
- Prefer abstention to a polished unsupported conclusion.
- Show the exact revision, source, method, coverage, and limitations.
- Label retrieval similarity as similarity until it is calibrated as probability.
- Treat repository policy from the trusted base revision as the local authority.
- Keep provider credentials and mutation tools out of analyzers and models.
- Require an explicit policy and fresh-revision precondition for any future effect.

## MVP recommendation

The first real deployment should be GitHub-only and read-only:

1. Receive and authenticate a GitHub App webhook.
2. Deduplicate and journal the delivery, then acknowledge quickly.
3. Fetch a complete, immutable pull-request snapshot.
4. Evaluate CODEOWNERS, required checks, explicit API signals, docs policy, and related-change candidates.
5. Emit a replayable JSON trace and a compact GitHub Check projection.
6. Capture whether a maintainer opened, used, corrected, or ignored each finding.

GitLab and Forgejo adapters should remain experimental until a conformance fixture suite proves signature handling, pagination, event semantics, revision binding, and permission failures.

## Explicit non-goals for the MVP

- Generating code or fixes.
- Auto-closing issues or pull requests.
- Auto-merging, approving, rejecting, or changing labels.
- Executing contributor code.
- General “PR quality,” contributor-reputation, burnout, or AI-authorship scores.
- A vector database before deterministic and PostgreSQL retrieval baselines are measured.
- Arbitrary in-process plugins.
- A microservice or Kubernetes deployment.

## Name screen

The original working names are not clean:

- `Open Maintainer` is already used by an active, closely related [Open Maintainer project](https://github.com/Open-Maintainer/open-maintainer).
- `Maintainer OS` and `AI Maintainer OS` are used by multiple repository-maintenance projects, including [ShinnosukeShimura/ai-maintainer-os](https://github.com/ShinnosukeShimura/ai-maintainer-os).
- `ForgeKeeper` appears in unrelated software and community contexts and is too collision-prone for a confident identity.

`MaintainerTrace` was selected as a provisional repository identity because the product centers on inspectable traces and a directional GitHub search did not surface an obvious direct project collision. This is not trademark clearance. Before a stable release, search package registries, domains, major forges, business registries, and relevant trademark databases with counsel where appropriate.

## Falsifiable product hypotheses

| Hypothesis | Minimum measurement |
|---|---|
| Evidence dockets reduce time to first useful maintainer action | Median time with and without the docket on comparable items |
| Unknown propagation improves trust | Maintainer-rated correctness of abstentions and false-certainty rate |
| Deterministic duplicate candidates are useful before embeddings | Precision at a fixed review budget on a held-out labeled set |
| Replayability helps resolve disputes and regressions | Percentage of reported mismatches reproducible from stored inputs |
| Read-only adoption is easier than write-enabled automation | Install-to-first-value rate and permission-related abandonment |

## Research limits

This scan is current only to the date above and is not exhaustive. Product behavior, repository status, provider limits, and names can change. Competitive descriptions are based on public documentation, not private implementation audits. Market differentiation and maintainers' willingness to adopt remain unvalidated hypotheses.
