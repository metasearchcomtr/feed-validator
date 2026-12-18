import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPublicFeedHostname, isBlockedHost, loadFeedInput } from "../src/input.js";

test("loads local file only when allowLocalFiles is explicitly enabled (secure-by-default #75)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metasearch-feed-"));
  const file = join(dir, "hotels.csv");
  await writeFile(file, "id,name\n1,Demo");
  await assert.rejects(() => loadFeedInput(file), /Local file inputs are disabled/);
  assert.equal(await loadFeedInput(file, { allowLocalFiles: true }), "id,name\n1,Demo");
});

test("blocks localhost and private IPs by default (SSRF protection)", async () => {
  for (const host of [
    "localhost",
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "0.0.0.1",
    "224.0.0.1",
    "::1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:1::1",
    "ff02::1",
  ]) {
    assert.equal(isBlockedHost(host), true, `Expected ${host} to be blocked`);
  }
  await assert.rejects(
    () => loadFeedInput("http://127.0.0.1:9999/feed.csv"),
    /Blocked private or reserved host/,
  );
  await assert.rejects(
    () => assertPublicFeedHostname("rebind.example", async () => ["10.0.0.5"]),
    /private or reserved IP/,
  );
});

test("loads local URL and follows redirect when allowPrivateHosts is explicitly enabled", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u.endsWith("/redirect")) {
      return new Response(null, { status: 302, headers: { Location: "/feed" } });
    }
    return new Response("id,name\n1,Demo", {
      status: 200,
      headers: { "Content-Type": "text/csv" },
    });
  }) as typeof fetch;
  try {
    const value = await loadFeedInput("http://127.0.0.1:8080/redirect", {
      allowPrivateHosts: true,
    });
    assert.equal(value, "id,name\n1,Demo");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects unsupported URL protocols, treats Windows drive paths as files, and enforces allowLocalFiles (#83, #84, #91)", async () => {
  await assert.rejects(() => loadFeedInput("file:///tmp/feed.csv"), /Only HTTP and HTTPS/);

  // Windows path C:\... must NOT be rejected as an unsupported URL scheme
  await assert.rejects(
    () => loadFeedInput("C:\\nonexistent-metasearch-dir\\hotels.csv", { allowLocalFiles: true }),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
  );

  await assert.rejects(
    () => loadFeedInput("examples/hotels.csv"),
    /Local file inputs are disabled/,
  );
  await assert.rejects(
    () => loadFeedInput("-"),
    /Local file and stdin inputs are disabled/,
  );
});
