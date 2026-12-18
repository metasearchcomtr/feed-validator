import { lookup } from "node:dns/promises";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { stdin } from "node:process";

const require = createRequire(import.meta.url);
function readPackageVersion(): string {
  for (const rel of ["../package.json", "../../package.json"]) {
    try {
      const pkg = require(rel) as { version?: string };
      if (pkg?.version) return pkg.version;
    } catch {}
  }
  return "0.2.0";
}
const PKG_VERSION = readPackageVersion();

export type HostResolver = (hostname: string) => Promise<string[]>;

export type LoadInputOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivateHosts?: boolean;
  /** Set false in multi-tenant servers to disable local filesystem reads and accept HTTP(S) URLs only. */
  allowLocalFiles?: boolean;
  resolver?: HostResolver;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const MAX_ALLOWED_BYTES = 20_000_000;
const DEFAULT_MAX_REDIRECTS = 3;
const FEED_ACCEPT_HEADER =
  "text/csv, text/tab-separated-values, application/xml, text/xml, application/json, text/plain;q=0.8, */*;q=0.5";

function isPrivateIpv4Octets(octets: number[]): boolean {
  if (
    octets.length !== 4 ||
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  )
    return true;
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  const c = octets[2] ?? -1;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function parseIpv6Groups(raw: string): number[] | null {
  let normalized = raw.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!normalized.includes(":")) return null;
  if (normalized.includes("%")) return null;

  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const ipv4 = tail.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return null;
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((v) => v < 0 || v > 255)) return null;
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = normalized.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  if (parts.length === 1 && left.length !== 8) return null;
  const missing = parts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return null;
  const rawGroups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (rawGroups.length !== 8) return null;

  const groups: number[] = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function isBlockedIpv6(host: string): boolean {
  const trimmed = host.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!trimmed.includes(":")) return false;
  if (trimmed.includes("%")) return true;
  const g = parseIpv6Groups(trimmed);
  if (!g) return true;

  const g0 = g[0] ?? 0;
  const g1 = g[1] ?? 0;
  const g2 = g[2] ?? 0;
  const g3 = g[3] ?? 0;
  const g4 = g[4] ?? 0;
  const g5 = g[5] ?? 0;
  const g6 = g[6] ?? 0;
  const g7 = g[7] ?? 0;

  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (allZeroPrefix6 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  if (allZeroPrefix6) {
    return isPrivateIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g2 === 1) return true;
  }
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0))) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  return false;
}

export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "169.254.169.254" || host === "0.0.0.0" || host === "::1") return true;
  if (isBlockedIpv6(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  return isPrivateIpv4Octets(ipv4.slice(1).map(Number));
}

function createDecoderFromContentType(contentType: string): TextDecoder {
  const match = contentType.match(/charset\s*=\s*["']?([^"';\s]+)/i);
  const label = match?.[1]?.trim();
  if (label) {
    try {
      return new TextDecoder(label);
    } catch {
      // Unsupported charset label — fall back to UTF-8.
    }
  }
  return new TextDecoder();
}

function decodeBufferBytes(bytes: Uint8Array, contentType = ""): string {
  if (contentType) {
    const match = contentType.match(/charset\s*=\s*["']?([^"';\s]+)/i);
    if (match?.[1]) return createDecoderFromContentType(contentType).decode(bytes);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Non-UTF-8 local CSV (common in Windows-1254 Turkish Excel exports); fall back cleanly.
    try {
      return new TextDecoder("windows-1254").decode(bytes);
    } catch {
      return new TextDecoder().decode(bytes);
    }
  }
}

function isIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[/, "").replace(/\]$/, "");
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

async function defaultNodeResolver(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((entry) => entry.address);
}

export async function assertPublicFeedHostname(
  hostname: string,
  resolver: HostResolver = defaultNodeResolver,
): Promise<void> {
  if (isBlockedHost(hostname)) {
    throw new Error(
      `Blocked private or reserved host '${hostname}'. Pass allowPrivateHosts / --allow-private only for trusted local endpoints.`,
    );
  }
  if (isIpLiteral(hostname)) return;
  let addresses: string[];
  try {
    addresses = await resolver(hostname);
  } catch (error) {
    throw new Error(
      `DNS lookup failed for '${hostname}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!addresses.length) throw new Error(`DNS lookup returned no addresses for '${hostname}'.`);
  if (addresses.some(isBlockedHost)) {
    throw new Error(
      `Blocked host '${hostname}' resolving to a private or reserved IP address.`,
    );
  }
}

async function readStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new Error(`Input exceeds the ${maxBytes} byte limit.`);
    chunks.push(buffer);
  }
  return decodeBufferBytes(Buffer.concat(chunks));
}

async function fetchWithLimits(
  initial: URL,
  options: {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    allowPrivateHosts: boolean;
    resolver: HostResolver;
  },
): Promise<string> {
  const deadlineMs = Date.now() + options.timeoutMs;
  let url = initial;
  for (let redirects = 0; redirects <= options.maxRedirects; redirects++) {
    if (url.username || url.password) {
      throw new Error("Feed URLs with embedded credentials are not allowed.");
    }
    if (Date.now() >= deadlineMs) {
      throw new Error(`URL request timed out after ${options.timeoutMs} ms.`);
    }
    if (!options.allowPrivateHosts) {
      await assertPublicFeedHostname(url.hostname, options.resolver);
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`URL request timed out after ${options.timeoutMs} ms.`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": `@metasearch/feed-validator/${PKG_VERSION}`,
            Accept: FEED_ACCEPT_HEADER,
          },
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw new Error(`URL request timed out after ${options.timeoutMs} ms.`);
        }
        throw error;
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        void response.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`Redirect response ${response.status} did not include a Location header.`);
        }
        if (redirects === options.maxRedirects) {
          throw new Error(`URL exceeded the ${options.maxRedirects} redirect limit.`);
        }
        url = new URL(location, url);
        if (!["http:", "https:"].includes(url.protocol)) {
          throw new Error("Only HTTP and HTTPS URL redirects are supported.");
        }
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`URL returned HTTP ${response.status}.`);
      }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`URL response exceeds the ${options.maxBytes} byte limit.`);
      }
      if (!response.body) return "";
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > options.maxBytes) {
              await reader.cancel().catch(() => {});
              throw new Error(`URL response exceeds the ${options.maxBytes} byte limit.`);
            }
            chunks.push(value);
          }
        }
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new Error(`URL request timed out after ${options.timeoutMs} ms.`);
        }
        throw error;
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return decodeBufferBytes(bytes, response.headers.get("content-type") || "");
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("Unexpected redirect loop.");
}

function isWindowsPath(source: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(source) || source.startsWith("\\\\");
}

export async function loadFeedInput(
  source: string,
  options: LoadInputOptions = {},
): Promise<string> {
  if (!source || !source.trim()) {
    throw new Error("Input source cannot be empty.");
  }
  const resolved = {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBytes: Math.min(options.maxBytes ?? DEFAULT_MAX_BYTES, MAX_ALLOWED_BYTES),
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    allowPrivateHosts: options.allowPrivateHosts ?? false,
    allowLocalFiles: options.allowLocalFiles ?? false,
    resolver: options.resolver ?? defaultNodeResolver,
  };
  if (source === "-") {
    if (!resolved.allowLocalFiles) {
      throw new Error("Local file and stdin inputs are disabled (allowLocalFiles: false).");
    }
    return readStdin(resolved.maxBytes);
  }
  let parsed: URL | undefined;
  if (!isWindowsPath(source)) {
    try {
      parsed = new URL(source);
    } catch {}
  }
  if (parsed) {
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Only HTTP and HTTPS feed URLs are supported.");
    }
    return fetchWithLimits(parsed, resolved);
  }
  if (!resolved.allowLocalFiles) {
    throw new Error("Local file inputs are disabled (allowLocalFiles: false). Pass an HTTP(S) URL.");
  }
  const info = await stat(source);
  if (info.size > resolved.maxBytes) {
    throw new Error(`Input exceeds the ${resolved.maxBytes} byte limit.`);
  }
  const data = await readFile(source);
  if (data.byteLength > resolved.maxBytes) {
    throw new Error(`Input exceeds the ${resolved.maxBytes} byte limit.`);
  }
  return decodeBufferBytes(data);
}
