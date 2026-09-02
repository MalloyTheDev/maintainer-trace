# Security policy

MaintainerTrace is pre-alpha research software. It has no production deployment and currently supports no security-maintained release line.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting feature for this repository when available. If that feature is unavailable, contact `@MalloyTheDev` privately through the contact method on the maintainer's GitHub profile. Do not include exploit details, credentials, private repository content, or personal data in a public issue.

Include the affected revision, impact, reproduction steps, and any suggested mitigation. You should receive an acknowledgement within seven days. Remediation and disclosure timing depend on severity and maintainer capacity; no bounty or fixed response SLA is offered.

## Current security posture

- The CLI reads local JSON and performs deterministic analysis.
- It does not receive webhooks, call forge APIs, execute contributor code, use model APIs, or mutate repositories.
- Hashes in a decision trace detect modification; they do not authenticate the original source.
- The target-service controls are documented in [docs/threat-model.md](docs/threat-model.md), not claimed as implemented.

Never use this pre-alpha scaffold as an authorization, merge-safety, vulnerability-severity, or contributor-reputation system.
