#!/usr/bin/env node
import { createRequire } from "node:module";
import { loadFeedInput } from "./input.js";
import {
  diffFeeds,
  formatFeedValidationSarif,
  platformResources,
  validateFeed,
  type FeedIssue,
  type FeedTarget,
  type FeedValidationResult,
} from "./engine.js";

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (require("../package.json") as { version: string }).version;

const TARGETS: Record<string, FeedTarget> = {
  wego: "wego",
  google: "google_hotel_center",
  "google-hotel-center": "google_hotel_center",
  google_hotel_center: "google_hotel_center",
  trivago: "trivago",
  meta: "meta_catalog",
  "meta-catalog": "meta_catalog",
  meta_catalog: "meta_catalog",
  criteo: "criteo",
  generic: "hotel_master_data",
  "hotel-master-data": "hotel_master_data",
  hotel_master_data: "hotel_master_data",
};

const BOOLEAN_FLAGS = new Set(["help", "h", "version", "v", "allow-private"]);
const KNOWN_FLAGS = new Set([
  "help",
  "h",
  "version",
  "v",
  "allow-private",
  "target",
  "targets",
  "format",
  "output",
  "fail-on",
  "timeout",
  "max-bytes",
  "max-redirects",
]);

type Args = {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
};

function parseArgs(argv: string[]): Args {
  const rawFirst = argv[0];
  if (rawFirst === undefined || rawFirst.trim() === "") {
    throw new Error(
      "Missing command. Expected 'validate', 'compare', or 'diff'. Run with --help for usage.",
    );
  }
  const command = rawFirst;
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  if (command === "-v" || command === "--version") {
    flags.set("version", true);
    return { command: "version", positionals, flags };
  }
  if (command === "-h" || command === "--help") {
    flags.set("help", true);
    return { command: "help", positionals, flags };
  }

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (token === "-v") {
      flags.set("version", true);
      continue;
    }
    if (token.startsWith("--")) {
      const rest = token.slice(2);
      const eqIdx = rest.indexOf("=");
      const name = eqIdx === -1 ? rest : rest.slice(0, eqIdx);
      const inline = eqIdx === -1 ? undefined : rest.slice(eqIdx + 1);
      if (!name) continue;
      if (!KNOWN_FLAGS.has(name)) {
        throw new Error(`Unknown flag '--${name}'. Run with --help to see supported options.`);
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (inline === undefined) {
          flags.set(name, true);
        } else if (inline.toLowerCase() === "true" || inline === "1") {
          flags.set(name, true);
        } else if (inline.toLowerCase() === "false" || inline === "0") {
          flags.set(name, false);
        } else {
          throw new Error(`Invalid boolean value '${inline}' for flag '--${name}'.`);
        }
        continue;
      }
      if (inline !== undefined) {
        flags.set(name, inline);
        continue;
      }
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags.set(name, next);
        i++;
      } else {
        throw new Error(`Missing value for flag '--${name}'.`);
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function str(flags: Map<string, string | boolean>, name: string, def?: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : def;
}

function num(
  flags: Map<string, string | boolean>,
  name: string,
  def: number,
  { min = 1, max }: { min?: number; max?: number } = {},
): number {
  const raw = str(flags, name);
  if (raw === undefined) return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min) {
    throw new Error(`--${name} must be a number >= ${min}.`);
  }
  if (max !== undefined && v > max) {
    throw new Error(`--${name} must be <= ${max}.`);
  }
  return v;
}

const KNOWN_FORMATS = new Set(["auto", "csv", "tsv", "json", "xml", "ndjson", "jsonl"]);

function resolveFormat(flags: Map<string, string | boolean>): string {
  const raw = (str(flags, "format", "auto") || "auto").toLowerCase();
  if (!KNOWN_FORMATS.has(raw)) {
    throw new Error(`Unknown --format '${raw}'. Expected auto, csv, tsv, json, xml, ndjson or jsonl.`);
  }
  return raw;
}

function resolveTarget(value?: string): FeedTarget {
  if (!value) throw new Error("Missing --target.");
  const resolved = TARGETS[value.toLowerCase()];
  if (!resolved) throw new Error(`Unknown target '${value}'.`);
  return resolved;
}

function resolveTargets(value?: string): FeedTarget[] {
  if (!value) throw new Error("Missing --targets.");
  return value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map(resolveTarget);
}

function resolveThreshold(flags: Map<string, string | boolean>): "error" | "warning" | "none" {
  const v = (str(flags, "fail-on", "error") || "error").toLowerCase();
  if (!["error", "warning", "none"].includes(v)) {
    throw new Error("--fail-on must be error, warning or none.");
  }
  return v as "error" | "warning" | "none";
}

function failed(issues: FeedIssue[], level: "error" | "warning" | "none"): boolean {
  if (level === "none") return false;
  if (level === "warning") return issues.some((i) => i.level === "error" || i.level === "warning");
  return issues.some((i) => i.level === "error");
}

function printResult(result: FeedValidationResult): void {
  const errors = result.issues.filter((i) => i.level === "error");
  const warnings = result.issues.filter((i) => i.level === "warning");
  console.log(
    `${platformResources[result.target].title}\n\nFormat:  ${result.format}\nRecords: ${result.records}\nScore:   ${result.score}/100`,
  );
  for (const [title, items] of [
    ["Errors", errors],
    ["Warnings", warnings],
  ] as const) {
    if (!items.length) continue;
    console.log(`\n${title}\n${"-".repeat(title.length)}`);
    for (const issue of items) {
      console.log(
        `${issue.code}${issue.rows?.length ? ` (${issue.rows.length} rows)` : ""}: ${issue.message}`,
      );
      if (issue.helpUrl) console.log(`  docs: ${issue.helpUrl}`);
    }
  }
  if (!errors.length && !warnings.length) console.log("\nNo errors or warnings detected.");
}

function printCompare(results: FeedValidationResult[]): void {
  console.log("Target                         Score  Errors  Warnings  Records");
  console.log("---------------------------------------------------------------");
  for (const r of results) {
    const e = r.issues.filter((i) => i.level === "error").length;
    const w = r.issues.filter((i) => i.level === "warning").length;
    console.log(
      `${platformResources[r.target].title.slice(0, 30).padEnd(30)} ${String(r.score).padStart(5)} ${String(e).padStart(7)} ${String(w).padStart(9)} ${String(r.records).padStart(8)}`,
    );
  }
}

function help(): void {
  console.log(`@metasearch/feed-validator

Usage:
  metasearch-feed-validator validate <file|url|-> --target <target> [options]
  metasearch-feed-validator compare <file|url|-> --targets <a,b,c> [options]
  metasearch-feed-validator diff <before> <after> [--target <target>] [options]

Targets: google-hotel-center, wego, trivago, meta, criteo, hotel-master-data

Options:
  --format auto|csv|tsv|json|xml|ndjson|jsonl
  --output pretty|json|sarif
  --fail-on error|warning|none
  --timeout <ms>         Total request+body timeout (1–300000, default: 15000)
  --max-bytes <bytes>    Maximum input size in bytes (default: 2000000, up to 20000000)
  --max-redirects <count>
  --allow-private        Allow fetching localhost / private network feed URLs
  -v, --version          Print CLI version
  -h, --help             Show this help message
`);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "version" || args.flags.get("version") === true) {
    console.log(PKG_VERSION);
    return 0;
  }
  if (args.command === "help" || args.command === "--help" || args.flags.get("help") === true) {
    help();
    return 0;
  }
  if (!["validate", "compare", "diff"].includes(args.command)) {
    throw new Error(`Unknown command '${args.command}'.`);
  }

  const loadOpts = {
    timeoutMs: num(args.flags, "timeout", 15_000, { min: 1, max: 300_000 }),
    maxBytes: num(args.flags, "max-bytes", 2_000_000, { min: 1, max: 20_000_000 }),
    maxRedirects: num(args.flags, "max-redirects", 3, { min: 0, max: 10 }),
    allowPrivateHosts: args.flags.get("allow-private") === true,
    allowLocalFiles: true,
  };
  const validateOpts = { maxChars: loadOpts.maxBytes };
  const format = resolveFormat(args.flags);
  const output = (str(args.flags, "output", "pretty") || "pretty").toLowerCase();
  const failOn = resolveThreshold(args.flags);

  if (args.command === "diff") {
    if (!["pretty", "json"].includes(output)) {
      throw new Error("diff supports --output pretty or json (SARIF is available for validate and compare).");
    }
    const [beforeSrc, afterSrc] = args.positionals;
    if (!beforeSrc || !afterSrc) {
      throw new Error("diff requires two sources: diff <before> <after>.");
    }
    const [before, after] = await Promise.all([
      loadFeedInput(beforeSrc, loadOpts),
      loadFeedInput(afterSrc, loadOpts),
    ]);
    const targetArg = str(args.flags, "target");
    const resolvedTarget = targetArg ? resolveTarget(targetArg) : undefined;
    const summary = diffFeeds(before, after, format, resolvedTarget, validateOpts);
    if (output === "json") {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `Before: ${summary.beforeRecords} records (${summary.beforeFormat}) -> After: ${summary.afterRecords} records (${summary.afterFormat})`,
      );
      console.log(
        `Added: ${summary.addedIds.length} | Removed: ${summary.removedIds.length} | Changed: ${summary.changedRecords.length}`,
      );
      if (summary.targetComparison) {
        const tc = summary.targetComparison;
        console.log(
          `${tc.target}: score ${tc.beforeScore} -> ${tc.afterScore} (${tc.scoreDelta >= 0 ? "+" : ""}${tc.scoreDelta}), errors ${tc.beforeErrors} -> ${tc.afterErrors}`,
        );
      }
    }
    if (resolvedTarget && failOn !== "none") {
      const afterValidation = validateFeed(resolvedTarget, after, format, validateOpts);
      return failed(afterValidation.issues, failOn) ? 1 : 0;
    }
    return 0;
  }

  const source = args.positionals[0];
  if (!source) {
    throw new Error("Missing input source. Provide a local file, HTTP(S) URL, or '-' for stdin.");
  }
  if (!["pretty", "json", "sarif"].includes(output)) {
    throw new Error("--output must be pretty, json or sarif.");
  }

  const input = await loadFeedInput(source, loadOpts);

  if (args.command === "validate") {
    const result = validateFeed(
      resolveTarget(str(args.flags, "target")),
      input,
      format,
      validateOpts,
    );
    if (output === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else if (output === "sarif") {
      console.log(JSON.stringify(formatFeedValidationSarif(result, source, PKG_VERSION), null, 2));
    } else {
      printResult(result);
    }
    return failed(result.issues, failOn) ? 1 : 0;
  }

  const results = resolveTargets(str(args.flags, "targets")).map((t) =>
    validateFeed(t, input, format, validateOpts),
  );
  if (output === "json") {
    console.log(JSON.stringify({ results }, null, 2));
  } else if (output === "sarif") {
    console.log(JSON.stringify(formatFeedValidationSarif(results, source, PKG_VERSION), null, 2));
  } else {
    printCompare(results);
  }
  return results.some((r) => failed(r.issues, failOn)) ? 1 : 0;
}

function wantsJsonError(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--output=json") return true;
    if (token === "--output" && argv[i + 1]?.toLowerCase() === "json") return true;
  }
  return false;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJsonError(process.argv.slice(2))) {
      console.error(JSON.stringify({ ok: false, error: message }));
    } else {
      console.error(`metasearch-feed-validator: ${message}`);
    }
    process.exitCode = 2;
  });
