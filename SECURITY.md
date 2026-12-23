# Security policy

MaintainerTrace is pre-alpha research software. It has no production deployment and currently supports no security-maintained release line.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting feature for this repository when available. If that feature is unavailable, contact `@MalloyTheDev` privately through the contact method on the maintainer's GitHub profile. Do not include exploit details, credentials, private repository content, or personal data in a public issue.

Include the affected revision, impact, reproduction steps, and any suggested mitigation. You should receive an acknowledgement within seven days. Remediation and disclosure timing depend on severity and maintainer capacity; no bounty or fixed response SLA is offered.

## Current security posture

- The CLI reads local JSON and performs deterministic analysis.
- `serve-webhooks` receives GitHub webhooks, verifies their signatures, and stores raw payloads in a local SQLite journal. The worker library stores pull request snapshots, policies, and traces in the same file. Treat that file as private repository data and serve the receiver only behind TLS.
- The GitHub reader and the delivery worker run only against recorded responses. Nothing calls a live forge API, executes contributor code, uses model APIs, or mutates repositories.
- Hashes in a decision trace detect modification; they do not authenticate the original source.
- Implemented ingress and worker controls are listed with their tests in [docs/threat-model.md](docs/threat-model.md#implemented-ingress-and-worker-controls). The other target-service controls there are design only and not claimed as implemented.

Never use this pre-alpha scaffold as an authorization, merge-safety, vulnerability-severity, or contributor-reputation system.
