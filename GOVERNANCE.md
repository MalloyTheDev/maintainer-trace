# Governance

MaintainerTrace uses a founder-led, contribution-driven model while the contracts and threat boundaries stabilize.

## Roles

- Project lead: `@MalloyTheDev` sets scope, appoints maintainers, and resolves decisions that do not reach consensus.
- Maintainers: review changes, steward modules, handle releases, and apply the security policy.
- Contributors: anyone participating under the Code of Conduct and contribution rules.

Roles are earned through sustained, constructive work and sound judgment, not contribution count alone. The project lead may add or remove maintainers publicly, with a short rationale except where privacy or security prevents it.

## Decisions

Routine changes use pull-request review. Changes to evidence semantics, schema compatibility, provider permissions, security boundaries, governance, or autonomous effects require a design issue and an architecture decision record. The preferred path is documented consensus. The project lead decides when consensus cannot be reached.

Security fixes may be developed privately and documented after coordinated disclosure. Code of Conduct matters follow its enforcement process and are not decided in public threads.

## Releases and compatibility

Pre-1.0 releases may change contracts, but breaking changes must be called out in the changelog and accompanied by schema-version guidance. The schema rule is [schema compatibility](docs/schema-compatibility.md). A release requires passing protected-branch checks, a maintainer review, and published release notes. Signed provenance and an SBOM are roadmap requirements before a production claim.

## Project values

Maintainer attention is finite. Evidence must be inspectable. Unknowns must stay visible. Automation remains accountable to human maintainers and repository policy.
