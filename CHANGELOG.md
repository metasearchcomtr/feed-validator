# Changelog

All notable changes to `@metasearch/feed-validator` are documented here.

## 0.2.0 — 2026-12-15

### Breaking Changes
- **Removed generic `metasearch` CLI bin alias:** Use `npx @metasearch/feed-validator`, `feed-validator`, or `metasearch-feed-validator` instead. Removing the overly generic `metasearch` binary prevents global PATH collisions with other tools.
- **Local filesystem access disabled by default in SDK `loadFeedInput()` (`allowLocalFiles: false`):** Calling `loadFeedInput()` from Node.js now accepts only HTTP(S) URLs unless `{ allowLocalFiles: true }` is explicitly passed, protecting multi-tenant servers from accidental arbitrary local file reads. The CLI continues to pass `allowLocalFiles: true` so local file and stdin (`-`) CLI workflows are unchanged.
- **Private/localhost URL fetching blocked by default (`allowPrivateHosts: false`):** `loadFeedInput()` and the CLI now reject `localhost`, loopback, RFC1918, link-local, CGNAT, multicast, NAT64, 6to4, Teredo, IPv4-mapped/IPv4-compatible IPv6 (`::7f00:1`) and hostnames resolving to private IPs by default. Pass `--allow-private` (or `{ allowPrivateHosts: true }`) only for trusted local/staging targets. *(Note: DNS checking is check-then-use prior to `fetch()`; combine with network egress rules in multi-tenant servers.)*

### Added
- **1:1 engine parity with `metasearch.com.tr` & MCP v1.5.0:** Upgraded `meta_catalog` from readiness pre-check to full **Meta Hotel Catalog (2027) published-contract** validation (`hotel_id`, structured address, neighborhood, coordinates, image URL, star rating halves, ISO currency prices, Feb 2027 migration advisory).
- **SARIF 2.1.0 output (`--output sarif` / `formatFeedValidationSarif`)** with accurate physical 1-based CSV/TSV line numbers across blank/multiline rows and `logicalLocations` for JSON/XML, plus a reusable composite **GitHub Action** (`action.yml`).
- **Semicolon (`;`) CSV detection:** Automatically parses semicolon-delimited spreadsheets (common in Turkish/European Excel exports) while emitting an actionable `SEMICOLON_DELIMITER_DETECTED` warning.
- **Stricter field validation:** Validates phone format, website URLs, star ratings (0–5 in 0.5 steps), price values on Google Hotel Center, and ISO-2 country codes on Wego.
- **Feed diffing & target mapping:** New `diff` CLI subcommand (honoring `--fail-on` with `--target`) plus `diffFeeds()` and `mapFeedToTarget()` SDK exports.
- **Actionable `helpUrl`** links attached to every `FeedIssue`.
- **CLI bins & ergonomics:** Exposed `"feed-validator"` (so `npx @metasearch/feed-validator` resolves unambiguously) and `"metasearch-feed-validator"`, added `--version` / `-v`, strict unknown-flag & `--format` validation, `--max-redirects 0`, and configurable `validateFeed(..., { maxChars })` honoring `--max-bytes` up to 20 MB.

### Fixed
- XML parser now reads `<![CDATA[...]]>` blocks verbatim, decodes numeric entities (`&#39;`, `&#x2014;`), and avoids double-decoding `&amp;quot;`.
- HTTP `--timeout` now covers full streaming response body reads (not only response headers).
- Updated `package-lock.json` to `0.2.0` and lowered Node engine support to `>=20.11.0`.

## 0.1.5

- Previous release synced with early feed validator rules.
