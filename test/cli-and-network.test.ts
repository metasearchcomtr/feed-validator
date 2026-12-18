import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  formatFeedValidationSarif,
  normalizeHotelRecords,
  parseFeed,
  validateFeed,
} from "../src/engine.js";
import { isBlockedHost, loadFeedInput } from "../src/input.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), "dist/cli.js");

test("XML parser decodes CDATA verbatim, preserves &amp;quot; and decodes numeric entities", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <listings>
    <listing>
      <id>H-CDATA</id>
      <name><![CDATA[Grand & Co <VIP> Hotel]]></name>
      <description>Rated &amp;quot;Best&amp;quot; &#x2014; &#39;Aegean&#39;</description>
      <address><component name="addr1"><![CDATA[Main St. <12>]]></component><component name="city">Izmir</component></address>
      <country>TR</country>
      <phone>+902325550101</phone>
    </listing>
  </listings>`;
  const parsed = parseFeed(xml, "google_hotel_center", "xml");
  assert.equal(parsed.rows[0]?.addr1, "Main St. <12>");
  const norm = normalizeHotelRecords(xml, "xml", "google_hotel_center");
  assert.equal(norm.records.length, 1);
  assert.equal(norm.records[0]?.name, "Grand & Co <VIP> Hotel");
  assert.equal(norm.records[0]?.description, 'Rated &quot;Best&quot; — \'Aegean\'');
});

test("HTTP URL loader enforces timeout during slow streaming response bodies, redirect limit and byte cap", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Slow streaming body timeout (#46)
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("id,name\n"));
          signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            controller.error(err);
          });
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/csv" } });
    }) as typeof fetch;

    await assert.rejects(
      loadFeedInput("https://example.com/slow.csv", {
        resolver: async () => ["93.184.216.34"],
        timeoutMs: 80,
      }),
      /timed out/i,
    );

    // 2. Redirect limit
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.com/next.csv" },
      })) as typeof fetch;

    await assert.rejects(
      loadFeedInput("https://example.com/loop.csv", {
        resolver: async () => ["93.184.216.34"],
        maxRedirects: 2,
      }),
      /redirect limit/i,
    );

    // 3. Streaming byte cap
    globalThis.fetch = (async () =>
      new Response("x".repeat(500), { status: 200 })) as typeof fetch;

    await assert.rejects(
      loadFeedInput("https://example.com/big.csv", {
        resolver: async () => ["93.184.216.34"],
        maxBytes: 100,
      }),
      /100 byte limit/i,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("validateFeed honors custom maxChars above 2 MB up to 20 MB", () => {
  const header = "id,name,address,city,country,phone\n";
  const row = "H1,Aegean Grand Hotel,Main Street 10000000000000000000000000000000,Izmir,TR,+902325550101\n";
  const bigCsv = header + row.repeat(26_000);
  assert.ok(bigCsv.length > 2_000_000);
  assert.throws(() => validateFeed("google_hotel_center", bigCsv), /2 MB validation limit/);
  const ok = validateFeed("google_hotel_center", bigCsv, "csv", { maxChars: 5_000_000 });
  assert.equal(ok.records, 26_000);
});

test("SARIF uses rowIndex + 2 for CSV and logicalLocations for JSON", () => {
  const csvRes = validateFeed("google_hotel_center", "id,name\nH1,Hotel One\nH2,Hotel Two");
  const csvSarif = formatFeedValidationSarif(csvRes, "hotels.csv") as {
    runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { region: { startLine: number } } }> }> }>;
  };
  assert.equal(csvSarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.region.startLine, 2);

  const jsonRes = validateFeed("google_hotel_center", JSON.stringify([{ id: "H1", name: "Only Name" }]));
  const jsonSarif = formatFeedValidationSarif(jsonRes, "https://example.com/feeds/hotels.json", "0.2.0") as {
    runs: Array<{
      tool: { driver: { version?: string } };
      results: Array<{
        ruleId: string;
        message: { text: string };
        partialFingerprints?: { primaryLocationLineHash?: string };
        locations: Array<{
          physicalLocation?: { artifactLocation?: { uri?: string } };
          logicalLocations?: Array<{ name: string }>;
        }>;
      }>;
    }>;
  };
  assert.equal(jsonSarif.runs[0]?.tool.driver.version, "0.2.0");
  assert.ok(jsonSarif.runs[0]?.results.some((r) => r.ruleId === "google_hotel_center/UNSUPPORTED_FORMAT"));
  const rowScoped = jsonSarif.runs[0]?.results.find((r) => r.ruleId === "google_hotel_center/MISSING_ADDRESS");
  assert.equal(rowScoped?.locations[0]?.logicalLocations?.[0]?.name, "record[0]");
  assert.match(rowScoped?.message.text || "", /record #1/);
  assert.equal(rowScoped?.locations[0]?.physicalLocation?.artifactLocation?.uri, "example.com/feeds/hotels.json");
  assert.match(rowScoped?.partialFingerprints?.primaryLocationLineHash || "", /^feed-validator:/);
});

test("SSRF host guard blocks IPv4-compatible IPv6 ::7f00:1", () => {
  assert.equal(isBlockedHost("::7f00:1"), true);
  assert.equal(isBlockedHost("::127.0.0.1"), true);
  assert.equal(isBlockedHost("0:0:0:0:0:0:7f00:1"), true);
  assert.equal(isBlockedHost("8.8.8.8"), false);
});

test("CLI supports --version, rejects unknown flags, and honors diff --fail-on", async () => {
  const ver = await execFileAsync(process.execPath, [CLI_PATH, "--version"]);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

  await assert.rejects(
    execFileAsync(process.execPath, [CLI_PATH, "validate", "examples/hotels.csv", "--bogus-flag"]),
    (err: { code?: number; stderr?: string }) =>
      err.code === 2 && Boolean(err.stderr?.includes("Unknown flag")),
  );

  const dir = await mkdtemp(path.join(tmpdir(), "fv-diff-"));
  try {
    const good = path.join(dir, "before.csv");
    const bad = path.join(dir, "after.csv");
    await writeFile(good, "id,name,address,city,country,phone\nH1,Ok Hotel,Main St 1,Izmir,TR,+902325550101\n");
    await writeFile(bad, "id,name\nH1,Broken Hotel\n");
    await assert.rejects(
      execFileAsync(process.execPath, [
        CLI_PATH,
        "diff",
        good,
        bad,
        "--target",
        "google-hotel-center",
        "--fail-on",
        "error",
      ]),
      (err: { code?: number }) => err.code === 1,
    );

    // Unknown --format rejected (#36)
    await assert.rejects(
      execFileAsync(process.execPath, [
        CLI_PATH,
        "validate",
        good,
        "--target",
        "google-hotel-center",
        "--format",
        "yaml",
      ]),
      (err: { code?: number; stderr?: string }) =>
        err.code === 2 && Boolean(err.stderr?.includes("Unknown --format")),
    );

    // diff --output sarif rejected (#36)
    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, "diff", good, bad, "--output", "sarif"]),
      (err: { code?: number; stderr?: string }) =>
        err.code === 2 && Boolean(err.stderr?.includes("diff supports --output pretty or json")),
    );

    // --max-redirects 0 accepted (#36)
    const zeroRedir = await execFileAsync(process.execPath, [
      CLI_PATH,
      "validate",
      good,
      "--target",
      "google-hotel-center",
      "--max-redirects",
      "0",
      "--fail-on",
      "none",
    ]);
    assert.match(zeroRedir.stdout, /Records:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SARIF tracks exact physical line numbers across blank/multiline CSV rows and emits single run for compare (#82, #91)", () => {
  const csvWithBlanksAndMultiline = [
    "",
    "id,name,description,country",
    "",
    'H1,Valid Hotel,"Line 1',
    'Line 2",TR',
    "H2,Missing Country,Single line,",
  ].join("\n");
  // Header is on line 2, H1 spans lines 4-5, H2 is on line 6!
  const res = validateFeed("google_hotel_center", csvWithBlanksAndMultiline);
  const sarif = formatFeedValidationSarif(res, "hotels.csv") as {
    runs: Array<{
      results: Array<{
        ruleId: string;
        locations: Array<{ physicalLocation: { region: { startLine: number } } }>;
      }>;
    }>;
  };
  const countryIssue = sarif.runs[0]?.results.find((r) => r.ruleId === "google_hotel_center/INVALID_COUNTRY");
  assert.equal(countryIssue?.locations[0]?.physicalLocation.region.startLine, 6);

  const compareSarif = formatFeedValidationSarif(
    [validateFeed("google_hotel_center", csvWithBlanksAndMultiline), validateFeed("wego", csvWithBlanksAndMultiline)],
    "hotels.csv",
  ) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string }> } } }> };
  assert.equal(compareSarif.runs.length, 1);
  assert.ok(compareSarif.runs[0]?.tool.driver.rules.some((r) => r.id.startsWith("google_hotel_center/")));
  assert.ok(compareSarif.runs[0]?.tool.driver.rules.some((r) => r.id.startsWith("wego/")));
});

test("CLI exits 2 on empty args, reads stdin (-), and action.yml version matches package.json (#86, #89, #91)", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [CLI_PATH]),
    (err: { code?: number }) => err.code === 2,
  );

  // Stdin validation via '-'
  const stdinOut = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, "validate", "-", "--target", "wego", "--output", "json"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end("id,name,address,city,country,latitude,longitude\nS1,Stdin Hotel,Main 1,Izmir,TR,38.4,27.1\n");
  });
  assert.equal(stdinOut.code, 0);
  assert.equal((JSON.parse(stdinOut.stdout) as { score: number }).score, 100);

  const pkg = JSON.parse(await readFile(path.resolve(process.cwd(), "package.json"), "utf8")) as {
    version: string;
  };
  const actionYml = await readFile(path.resolve(process.cwd(), "action.yml"), "utf8");
  assert.match(actionYml, new RegExp(`default:\\s*"${pkg.version.replaceAll(".", "\\.")}"`));
});
