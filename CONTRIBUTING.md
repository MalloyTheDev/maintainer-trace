# Contributing

MaintainerTrace welcomes bug reports, design critiques, fixtures, documentation, and code. The project is pre-alpha, so open an issue before investing in a large change.

## Ground rules

- Preserve the evidence-first invariants in the README.
- Prefer a small deterministic baseline before adding model inference.
- Represent unavailable data as `unknown` or `partial`, never as an empty success.
- Never add a provider mutation without an explicit policy gate, idempotency design, audit receipt, and fresh-revision check.
- Do not include private repository data, credentials, personal data, or real vulnerability details in fixtures.
- Keep dependencies minimal and explain the trust and maintenance cost of a new one.

## Development

Requirements: Node.js 24 or newer.

```bash
npm install
npm run check
npm run test:coverage
npm run demo
```

Node 24 executes this repository's erasable TypeScript syntax directly. The only runtime dependency is `@cfworker/json-schema`. It validates the published JSON Schemas, has no transitive dependencies, and interprets schemas instead of compiling them into code. The trust and compatibility notes are in [schema compatibility](docs/schema-compatibility.md) and [ADR 0005](docs/adr/0005-json-schema-contracts.md).

## Proposing a change

1. Search existing issues and pull requests.
2. For architecture or schema changes, open a design issue first.
3. Add or update tests, fixtures, schemas, and documentation together.
4. Run the full local checks.
5. Keep commits focused and sign them off.

Commit sign-off certifies the [Developer Certificate of Origin 1.1](https://developercertificate.org/). Add it with:

```bash
git commit --signoff
```

## AI-assisted contributions

AI-assisted contributions are welcome, but the contributor remains accountable for every line. You must understand, test, and be able to defend the change. Do not submit unreviewed generated output, fabricated evidence, undisclosed copied material, or private data. If a pull-request template asks how a change was produced, answer accurately. Contributions are evaluated on evidence and project fit, not presumed authorship.

## Pull-request expectations

A reviewable pull request includes:

- the problem and why it belongs in MaintainerTrace;
- exact behavior before and after;
- tests and commands run;
- security and privacy consequences;
- evidence-model or compatibility consequences;
- known limitations and follow-up work.

Maintainers may close generated, repetitive, unsupported, or off-scope submissions to protect review capacity.
