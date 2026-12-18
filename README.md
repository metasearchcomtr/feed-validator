# @metasearch/feed-validator

[![npm version](https://img.shields.io/npm/v/%40metasearch%2Ffeed-validator)](https://www.npmjs.com/package/@metasearch/feed-validator)
[![CI](https://github.com/metasearchcomtr/feed-validator/actions/workflows/ci.yml/badge.svg)](https://github.com/metasearchcomtr/feed-validator/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Open-source hotel feed validation CLI and Node.js SDK for travel and metasearch integrations.

Validate hotel data against published requirements for **Google Hotel Center**, **Wego Hotels**, **trivago FastConnect**, and **Meta Hotel Catalog (2027)**, run readiness checks for **Criteo**, or apply platform-independent hotel master-data quality checks.

> This project is independent and is not an official validator or certification tool for Google, Wego, trivago, Meta, or Criteo.

## Install

Use it without installing:

```bash
npx @metasearch/feed-validator validate hotels.csv --target google-hotel-center
```

Or install it in a project:

```bash
npm install @metasearch/feed-validator
```

Requires Node.js 20.11+ (tested on Node 20 and 22).

## Quick start

### Validate a local file

```bash
npx @metasearch/feed-validator validate hotels.csv --target google-hotel-center
```

### Try the repository sample

```bash
npx @metasearch/feed-validator validate examples/hotels.csv --target google-hotel-center
npx @metasearch/feed-validator compare examples/hotels.csv --targets google-hotel-center,wego,trivago
```

The files under [`examples/`](examples/) are synthetic and safe to use in documentation, demos and CI examples.

### Validate a public URL

```bash
npx @metasearch/feed-validator validate https://example.com/hotels.xml --target wego
```

### Validate stdin

```bash
curl -s https://example.com/hotels.csv \
  | npx @metasearch/feed-validator validate - --target trivago
```

### Compare several targets

```bash
npx @metasearch/feed-validator compare hotels.csv \
  --targets google-hotel-center,wego,trivago
```

### Machine-readable & SARIF output (GitHub Code Scanning)

```bash
npx @metasearch/feed-validator validate hotels.csv \
  --target google-hotel-center \
  --output json

npx @metasearch/feed-validator validate hotels.csv \
  --target meta \
  --output sarif > feed-validation.sarif
```

### Diff two static feeds

```bash
npx @metasearch/feed-validator diff yesterday.csv today.csv \
  --target google-hotel-center \
  --fail-on error
```

When `--target` is provided, `diff` also evaluates `--fail-on` against the `after` snapshot so it can act as a CI gate.

### Allow private / localhost URLs (local dev only)

Remote URL fetching blocks private, loopback, link-local and reserved IPs by default (SSRF protection). Pass `--allow-private` only for trusted local development servers:

```bash
npx @metasearch/feed-validator validate http://127.0.0.1:8080/hotels.csv --target wego --allow-private
```

### Use it as a CI gate

Pin an exact version in CI pipelines for reproducible builds:

```bash
npx --yes @metasearch/feed-validator@0.2.0 validate hotels.csv \
  --target google-hotel-center \
  --fail-on error
```

In `--output json`, `issues[].rows` contains **0-based** record indices (excluding the CSV/TSV header row). SARIF output maps records to **1-based** physical file line numbers.

A complete GitHub Actions example is available in [`examples/README.md`](examples/README.md).

Exit codes:

| Code | Meaning |
| ---: | --- |
| `0` | Validation passed at the configured threshold |
| `1` | Validation threshold failed |
| `2` | CLI, input, fetch, or parse error |

## Supported targets

| CLI target | Validator mode | Notes |
| --- | --- | --- |
| `google-hotel-center` | Published-contract validation | Checks documented hotel list/feed requirements implemented by this project |
| `wego` | Published-contract validation | Checks documented Wego hotel feed requirements implemented by this project |
| `trivago` | Published-contract validation | Checks documented trivago hotel-data requirements implemented by this project |
| `meta` | Published-contract validation (2027) | Checks documented Meta Hotel Catalog fields (`hotel_id`, address, neighborhood, geo, image, price) and Feb 2027 migration notes |
| `criteo` | Readiness / mapping pre-check | Not Criteo certification |
| `hotel-master-data` | Generic quality check | Platform-independent hotel master-data checks |

Published-contract validation and readiness checks are intentionally kept separate. Undocumented mandatory fields are not invented.

## Supported input formats

The parser supports:

- CSV
- TSV
- JSON
- NDJSON / JSONL (`--format ndjson` or `--format jsonl`)
- XML

Format detection is automatic by default and can be overridden with `--format`.

## CLI options

```text
--target <target>
--targets <a,b,c>
--format auto|csv|tsv|json|xml|ndjson|jsonl
--output pretty|json|sarif
--fail-on error|warning|none
--timeout <ms>         (default: 15000; covers headers and streaming body reads)
--max-bytes <bytes>    (default: 2000000 = 2 MB, max: 20000000 = 20 MB)
--max-redirects <count> (default: 3; pass 0 to disable redirects)
--allow-private
-v, --version
-h, --help
```

### Reusable GitHub Action (with SARIF upload)

Pin to an exact release tag (for example `@v0.2.0`) and grant `security-events: write`. Use `if: always()` on `upload-sarif` so findings still appear in GitHub Code Scanning when `fail-on: error` fails the job:

```yaml
permissions:
  contents: read
  security-events: write

steps:
  - uses: actions/checkout@v5
  - uses: metasearchcomtr/feed-validator@v0.2.0
    id: feed
    with:
      feed: feeds/hotels.csv
      target: google-hotel-center
      output: sarif
      sarif-file: feed-validation.sarif
      fail-on: error
      version: "0.2.0"
  - uses: github/codeql-action/upload-sarif@v3
    if: always() && hashFiles('feed-validation.sarif') != ''
    with:
      sarif_file: feed-validation.sarif
```

## Node.js SDK

```ts
import {
  validateFeed,
  normalizeHotelRecords,
  comparePlatformRequirements,
} from "@metasearch/feed-validator";

const result = validateFeed("google_hotel_center", csv);
console.log(result.score, result.issues);
```

For Node-specific input loading:

```ts
import {
  loadFeedInput,
  validateFeed,
} from "@metasearch/feed-validator/node";

const content = await loadFeedInput("https://example.com/hotels.csv");
const result = validateFeed("wego", content);
```

## Security and URL inputs

Remote URL loading accepts only HTTP and HTTPS without embedded credentials, with a total timeout deadline (`--timeout`), redirect limits (`--max-redirects 0` disables redirects), and a **2 MB default** payload limit (configurable up to **20 MB** via `--max-bytes`). **Private, loopback, link-local, metadata, CGNAT, documentation (`2001:db8::/32`), SIIT, and reserved IP ranges (including DNS results) are blocked by default (`allowPrivateHosts: false`), and SDK `loadFeedInput()` disables local filesystem reads by default (`allowLocalFiles: false`).** Pass `--allow-private` only for trusted local development servers, and pass `{ allowLocalFiles: true }` in Node.js SDK code only for trusted local file paths. For multi-tenant servers, pair with network-level egress rules (DNS validation is check-then-use prior to `fetch()`).

When installing globally, use `metasearch-feed-validator` or `feed-validator` (or invoke `npx @metasearch/feed-validator` without installing).

Do not post private hotel feeds, credentials, or customer data in public GitHub issues. See [SECURITY.md](SECURITY.md).

## MCP server

Prefer an agent-native interface? The companion remote MCP server is available at:

```text
https://metasearch.com.tr/mcp
```

Repository: [metasearchcomtr/metasearch-mcp](https://github.com/metasearchcomtr/metasearch-mcp)

Registry identity: `tr.com.metasearch/metasearch-mcp`

## Documentation

- [Example feeds and CI usage](examples/README.md)
- [Hotel Feed Validator](https://metasearch.com.tr/en/tools/hotel-feed-validator)
- [Hotel feed requirements comparison](https://metasearch.com.tr/en/compare/hotel-feed-requirements)
- [Validate hotel feeds with MCP](https://metasearch.com.tr/en/resources/validate-hotel-feeds-with-mcp)
- [Travel AI Search (GEO/AEO) Readiness CLI (`@metasearch/ai-readiness`)](https://github.com/metasearchcomtr/ai-readiness)

## Contributing

Issues and focused pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
