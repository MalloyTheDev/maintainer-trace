# Provider conformance

Status: the harness and the GitHub reader are implemented. No live GitHub transport, GitHub App authentication, or installation token handling exists yet, so no provider is advertised as supported.

## Why this exists

A forge adapter can compile and still be wrong in the ways that matter most to MaintainerTrace: a file list that stops at page two, a green check from an older commit, a permission error read as an empty list. The conformance harness runs an adapter against recorded provider responses and checks those behaviors directly. Writing an adapter is not enough to call a provider supported.

## What a reader returns

`ProviderAdapter.collect` (in `src/providers/types.ts`) returns one of two results.

- `unavailable`, with a reason (`unauthenticated`, `permission_denied`, `installation_suspended`, `rate_limited`, `not_found_or_no_access`, `provider_error`, `request_refused`, `provider_unreachable`, or `malformed_response`) and the omissions that explain it. Nothing is presented as collected.
- `collected`, with:
  - a deep-frozen `ChangeSnapshot` for analyzers;
  - `files`, `checks`, and `relatedChanges` collections, each with its items, a coverage state (`complete`, `partial`, or `unknown`), and its omissions;
  - a `PayloadRef` on every item and on the subject, which points at the exact response bytes in a content-addressed `PayloadStore` through an RFC 6901 JSON Pointer, so provider-specific fields stay reachable after normalization;
  - a revision check that records the head and base SHA before and after collection.

The transport is the only object that holds a credential. Analyzers receive the snapshot, never the transport or the store.

## GitHub reader behavior

`collectGitHubPullRequest` in `src/providers/github.ts`:

- Reads the pull request, then its files, check runs, commit statuses, and referenced issues, then reads the pull request again.
- Follows pagination only by page number on the request it built. The URL in a `Link` header is never requested, so a hostile header cannot point the reader at another host. A `Link` header that skips a page or cannot be parsed stops reading and marks the list partial.
- Marks a list partial when a later page fails, when fewer items arrive than the provider reported, or when the pull request reports more files than GitHub will list (3000). A failure on the first page leaves the list unknown, never empty.
- Keeps each check run's own `head_sha`. Records for the evaluated head are listed before records for other SHAs, so the engine cannot choose a stale record when a current one with the same name exists. A stale record still reaches the engine, which reports it as stale and never as a pass. When several current records share a name and platform, such as the same job in two workflows or a commit status named like a check run, the engine uses the worst of them and records the conflict as a limitation, so a passing record cannot hide a failing or unfinished one.
- Treats only a completed `success` as a passing check run. `neutral`, `skipped`, `stale`, and conclusions GitHub adds later are unknown.
- Splits a check name such as `test (linux)` into a name and a platform, to match maintainer policy.
- Maps `copied` to `added` with a previous path, and `changed` or `unchanged` to `modified`. A file status it does not know is left out and named in the omissions instead of being guessed.
- Collects up to 20 same-repository `#123` references from the description, ignoring code spans, fenced code, URLs, and the pull request itself. Cross-repository references and references that cannot be read are named in the omissions.
- If the head or base moved between the first and last read, binds the snapshot to the new revision and marks files and checks unknown, because they describe the old one. If the second read fails, complete collections drop to partial.

## Reads outside the harness

The delivery worker makes two more GitHub reads. They are not part of `ProviderAdapter`, no conformance requirement covers them, and their tests use recorded responses only:

- `readGitHubBasePolicy` in `src/providers/github-policy.ts` reads the policy file at the exact base SHA. It refuses a file over 256 KiB, a path that is not a file, and content that does not match the policy schema.
- `listUpdatedPullRequests` in `src/providers/github-updates.ts` lists open pull requests, most recently updated first, until it reaches one older than the requested time. It reports the list as partial or unknown when a page or an entry could not be read.

## Known limits

- The `installation_suspended` reason comes from a 403 whose message contains "suspended". That is observed behavior, not documented by GitHub, so it is on the live verification checklist below.
- Pagination reads only the page number because the files, check runs, and commit status endpoints are page-numbered. That handling must not be reused for cursor-paginated endpoints, whose next link carries a cursor.
- GitHub limits the check runs listed for a ref to those in the 1000 most recent check suites. The reader cannot detect when that limit drops older runs.
- Related changes are read through the issues endpoint, so their ids are issue ids, not pull request ids. The merged state comes from `pull_request.merged_at` in that response and is to be confirmed live.

### Live verification checklist

A live verification record for GitHub must confirm at least:

- that a suspended installation answers 403 with "suspended" in the message;
- that the issues endpoint returns `pull_request.merged_at` for a merged pull request, so related changes report merged state correctly;
- that the contents endpoint returns the policy file for an exact base SHA as base64, and 404 when it is absent;
- that the pull request list is ordered by `updated_at`, newest first, and carries `base.repo.id`.

## Requirements

`CONFORMANCE_REQUIREMENTS` in `src/providers/conformance.ts` lists the behaviors every adapter must prove:

| Requirement | What it proves |
|---|---|
| `multi-page-files` | Files spread over several pages are all collected. |
| `truncated-or-interrupted-files` | A list that stops early or fails part way is partial, with the gap named. |
| `current-and-stale-checks` | A check for an older head keeps that head and is never a pass. |
| `force-push-between-reads` | A moved head or base rebinds the snapshot and marks older evidence unknown. |
| `missing-permission` | Missing permission is unavailable or unknown, never empty. |
| `installation-suspended` | A suspended installation is its own failure. |
| `provider-unavailable` | Rate limits, unreachable hosts, and malformed responses are unavailable. |
| `renamed-and-removed-files` | Renamed, removed, and copied files keep their status and previous path. |
| `complete-empty-vs-unknown` | A truly empty collection is complete; one that could not be read is unknown. |
| `related-references` | Referenced issues and pull requests are collected or named. |

Every cassette run also checks invariants that hold for any adapter: the snapshot names the right provider, is immutable, and is bound to a head and base SHA; each collection matches the snapshot; partial and unknown collections name at least one omission; every payload reference resolves to a provider object; no stale check is listed before a current one with the same name and platform; and every recorded request was made.

## Cassettes

The GitHub cassettes live in `test/fixtures/github/`. Each is a JSON document with:

- `description` and `requirements` (one or more requirement IDs);
- `request`, the owner, repository, pull request number, observation time, and page size;
- `interactions`, the recorded responses in the order the reader must request them. A path must be an API path, never a URL. A response has a `status`, optional `headers`, and either a JSON `body` or raw `bodyText`. `{"error": "unreachable"}` simulates a request that never got a response;
- `expect`, the result the adapter must produce: status, reason, coverage, exact normalized items, omission substrings, the bound revision, and whether the revision was stable.

The replay transport serves interactions strictly in order and refuses any request that was not recorded. All cassette data is synthetic and uses `.invalid` hosts.

## Support levels

`assessProvider` decides how far a provider can be trusted:

| Level | Meaning |
|---|---|
| `unsupported` | No adapter, or the adapter reports itself as a different provider. |
| `experimental` | An adapter exists, but at least one requirement has no cassette or fails. |
| `fixture-conformant` | Every requirement passes against recorded responses. |
| `supported` | Fixture-conformant, plus a recorded live verification with a date, forge version, and reviewer. |

`advertisedProviders` returns only `supported` providers. Today that list is empty. GitHub is fixture-conformant. GitLab and Forgejo have no adapter and are unsupported, and an adapter that only implements the interface stays experimental.

## Adding a provider

1. Implement `ProviderAdapter` for the forge, with a transport that owns its credential.
2. Record cassettes for every requirement from a test instance of that forge, replacing identifiers and hosts with synthetic values.
3. Run the cassettes with `runConformance` and fix every problem it reports.
4. Verify against a live instance, then record the live verification before calling the provider supported.
