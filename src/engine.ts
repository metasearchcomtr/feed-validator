import {
  detectDelimiter,
  duplicateRows,
  getValue,
  hasValue,
  invalidCoordinateRows,
  parseDelimitedRecords,
  type FeedRecord,
} from "./core.js";

export type FeedTarget =
  "wego" | "google_hotel_center" | "trivago" | "meta_catalog" | "criteo" | "hotel_master_data";
export type FeedFormat = "JSON" | "XML" | "CSV" | "TSV" | "NDJSON";
export type FeedIssue = {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  rows?: number[];
  helpUrl?: string;
};
export type FeedValidationResult = {
  target: FeedTarget;
  format: FeedFormat;
  records: number;
  score: number;
  issues: FeedIssue[];
  coverage: Record<string, { present: number; missing: number }>;
};
export type CanonicalHotelRecord = {
  sourceIndex: number;
  id?: unknown;
  name?: unknown;
  description?: unknown;
  address?: unknown;
  city?: unknown;
  province?: unknown;
  postalCode?: unknown;
  country?: unknown;
  neighborhood?: unknown;
  phone?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  link?: unknown;
  image?: unknown;
  price?: unknown;
  currency?: unknown;
  availability?: unknown;
  brand?: unknown;
  category?: unknown;
  starRating?: unknown;
  amenities?: unknown;
};
export type PlatformRequirement = {
  field: string;
  label: string;
  level: "required" | "recommended" | "informational";
  formats?: FeedFormat[];
  note?: string;
};

export const feedTargets = [
  "wego",
  "google_hotel_center",
  "trivago",
  "meta_catalog",
  "criteo",
  "hotel_master_data",
] as const satisfies readonly FeedTarget[];

const aliases = {
  id: [
    "id",
    "hotel_id",
    "property_id",
    "item_id",
    "product_id",
    "offer_id",
    "code",
    "partner_reference",
  ],
  name: ["name", "hotel_name", "property_name", "title", "product_name"],
  description: [
    "description",
    "hotel_description",
    "property_description",
    "product_description",
    "desc",
  ],
  address: ["address", "property_address", "street_address", "addr1", "address.addr1", "street"],
  city: ["city", "city_name", "address.city"],
  province: ["province", "state", "region", "address.region"],
  postal: ["postal_code", "postcode", "zip", "zip_code", "address.postal_code"],
  country: ["country", "country_code", "address.country"],
  neighborhood: ["neighborhood[0]", "neighborhood", "neighborhoods"],
  phone: ["phone", "telephone", "phone_number"],
  latitude: ["latitude", "lat"],
  longitude: ["longitude", "lng", "lon", "long"],
  link: ["link", "url", "website", "web", "hotel_url", "landing_url", "product_url"],
  image: ["image[0].url", "image", "images", "image_url", "image_link", "picture_url", "photos"],
  price: ["price", "sale_price", "base_price", "amount"],
  currency: ["currency", "currency_code"],
  availability: ["availability", "status", "stock"],
  brand: ["brand", "hotel_brand", "chain", "chain_name"],
  category: [
    "category",
    "product_type",
    "property_type",
    "google_product_category",
    "accommodation type",
    "accommodation_type",
  ],
  star: ["star_rating", "stars"],
  amenities: ["amenities", "facilities"],
} as const;

const MAX_JSON_DEPTH = 64;
const MAX_FEED_RECORDS = 100_000;
const MAX_CSV_COLUMNS = 500;
const MAX_XML_NODES = 100_000;

function assertSafeJsonDepth(input: string) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      depth++;
      if (depth > MAX_JSON_DEPTH) throw new Error("too_deep");
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
  }
}

function parseJson(input: string): FeedRecord[] {
  assertSafeJsonDepth(input);
  const parsed = JSON.parse(input) as unknown;
  if (Array.isArray(parsed)) {
    if (parsed.length > MAX_FEED_RECORDS) throw new Error("too_many_records");
    return parsed.filter((value) => value && typeof value === "object") as FeedRecord[];
  }
  if (parsed && typeof parsed === "object") {
    const object = parsed as FeedRecord;
    const preferred = ["hotels", "properties", "items", "products", "listings", "records"]
      .map((key) => object[key])
      .find(Array.isArray);
    const array = preferred ?? Object.values(object).find(Array.isArray);
    if (Array.isArray(array)) {
      if (array.length > MAX_FEED_RECORDS) throw new Error("too_many_records");
      return array.filter((value) => value && typeof value === "object") as FeedRecord[];
    }
    return [object];
  }
  throw new Error("No feed records found in JSON.");
}

const resultRowLines = new WeakMap<FeedValidationResult, number[]>();

function countNewlines(text: string, from = 0, to = text.length): number {
  let count = 0;
  for (let i = from; i < to; i++) {
    const ch = text[i];
    if (ch === "\n") count++;
    else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      count++;
    }
  }
  return count;
}

function parseNdjson(input: string): { rows: FeedRecord[]; rowLines: number[] } {
  const rows: FeedRecord[] = [];
  const rowLines: number[] = [];
  const rawLines = input.split(/\r?\n/);
  rawLines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) return;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        rows.push(value as FeedRecord);
        rowLines.push(idx + 1);
        return;
      }
      throw new Error("not_object");
    } catch {
      throw new Error(`Invalid NDJSON at line ${idx + 1}.`);
    }
  });
  if (!rows.length) throw new Error("No feed records found in NDJSON.");
  return { rows, rowLines };
}

function decodeXmlEntities(value: string) {
  return value.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (full, entity: string) => {
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "amp") return "&";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (entity.startsWith("#")) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

const XML_RECORD_FIELDS = new Set<string>([
  "id",
  "hotel_id",
  "partner_reference",
  "name",
  "description",
  "desc",
  "address",
  "addr1",
  "street",
  "city",
  "region",
  "province",
  "state",
  "postal_code",
  "postcode",
  "country",
  "neighborhood",
  "phone",
  "latitude",
  "longitude",
  "link",
  "url",
  "web",
  "website",
  "image",
  "image_url",
  "image_link",
  "price",
  "base_price",
  "sale_price",
  "currency",
  "availability",
  "brand",
  "hotel_brand",
  "category",
  "property_type",
  "accommodation_type",
  "star_rating",
  "stars",
  "amenities",
  ...Object.values(aliases)
    .flat()
    .map((name) => name.toLowerCase())
    .filter((name) => /^[a-z][a-z0-9_:-]*$/.test(name)),
]);

const XML_ADDRESS_COMPONENTS = new Set([
  "addr1",
  "city",
  "region",
  "province",
  "postal_code",
  "country",
]);

const MAX_XML_RECORDS = 100_000;
const MAX_XML_FIELD_DEPTH = 64;

function hasClosingTag(lower: string, tag: string): boolean {
  const needle = `</${tag}`;
  let idx = lower.indexOf(needle);
  while (idx !== -1) {
    const after = lower[idx + needle.length];
    if (after === ">" || after === " " || after === "\t" || after === "\n" || after === "\r") {
      return true;
    }
    idx = lower.indexOf(needle, idx + needle.length);
  }
  return false;
}

function findXmlTagEnd(input: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

function extractXmlAttr(rawAttrs: string, attrName: string): string {
  const rx = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = rawAttrs.match(rx);
  return (match?.[1] ?? match?.[2] ?? "").trim();
}

function parseXml(input: string, target: FeedTarget): { rows: FeedRecord[]; rowLines: number[] } {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(input)) {
    throw new Error("unsafe_xml");
  }
  const preferred =
    target === "google_hotel_center" || target === "meta_catalog"
      ? ["listing"]
      : target === "trivago"
        ? ["hotel"]
        : ["hotel", "property", "item", "product", "entry", "listing"];
  const lower = input.toLowerCase();
  const recordTag = preferred.find((tag) => hasClosingTag(lower, tag));
  if (!recordTag) throw new Error("No feed records found in XML.");

  const structuredTarget = target === "google_hotel_center" || target === "meta_catalog";
  const rows: FeedRecord[] = [];
  const rowLines: number[] = [];

  type ActiveField = {
    key: string;
    tag: string;
    buf: string[];
    isAddress?: boolean;
    hasChildComponent?: boolean;
  };

  let inRecord = false;
  let currentRecord: FeedRecord = {};
  let recordStartLine = 1;
  let activeFields: ActiveField[] = [];
  let nodeCount = 0;
  let line = 1;
  let i = 0;

  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt === -1) break;

    if (lt > i) {
      if (inRecord && activeFields.length > 0) {
        const text = decodeXmlEntities(input.slice(i, lt));
        if (text) activeFields[activeFields.length - 1]!.buf.push(text);
      }
      line += countNewlines(input, i, lt);
    }

    if (input.startsWith("<!--", lt)) {
      const end = input.indexOf("-->", lt + 4);
      if (end === -1) throw new Error(`Malformed XML: unclosed comment starting at line ${line}.`);
      line += countNewlines(input, lt, end + 3);
      i = end + 3;
      continue;
    }

    if (input.startsWith("<![CDATA[", lt)) {
      const end = input.indexOf("]]>", lt + 9);
      if (end === -1)
        throw new Error(`Malformed XML: unclosed CDATA section starting at line ${line}.`);
      if (inRecord && activeFields.length > 0) {
        activeFields[activeFields.length - 1]!.buf.push(input.slice(lt + 9, end));
      }
      line += countNewlines(input, lt, end + 3);
      i = end + 3;
      continue;
    }

    if (input.startsWith("<?", lt) || input.startsWith("<!", lt)) {
      const end = findXmlTagEnd(input, lt + 2);
      if (end === -1)
        throw new Error(`Malformed XML: unclosed declaration starting at line ${line}.`);
      line += countNewlines(input, lt, end + 1);
      i = end + 1;
      continue;
    }

    const gt = findXmlTagEnd(input, lt + 1);
    if (gt === -1)
      throw new Error(`Malformed XML: unclosed tag or attribute quote starting at line ${line}.`);
    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) throw new Error("too_many_nodes");
    const tagLine = line;
    line += countNewlines(input, lt, gt + 1);

    const rawTag = input.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    const isClosing = rawTag.startsWith("/");
    const isSelfClosing = !isClosing && rawTag.endsWith("/");
    const cleaned = rawTag.replace(/^\/|\/$/g, "").trim();
    const spaceIdx = cleaned.search(/\s/);
    const tagName = (spaceIdx === -1 ? cleaned : cleaned.slice(0, spaceIdx)).toLowerCase();
    const rawAttrs = spaceIdx === -1 ? "" : cleaned.slice(spaceIdx + 1);
    if (!tagName) continue;

    if (!isClosing) {
      if (tagName === recordTag) {
        if (!isSelfClosing) {
          inRecord = true;
          currentRecord = {};
          recordStartLine = tagLine;
          activeFields = [];
        }
        continue;
      }
      if (!inRecord || isSelfClosing) continue;
      if (activeFields.length >= MAX_XML_FIELD_DEPTH) continue;

      if (structuredTarget && tagName === "component") {
        const comp = extractXmlAttr(rawAttrs, "name").toLowerCase();
        if (XML_ADDRESS_COMPONENTS.has(comp)) {
          for (let k = activeFields.length - 1; k >= 0; k--) {
            if (activeFields[k]!.isAddress) {
              activeFields[k]!.hasChildComponent = true;
              break;
            }
          }
          activeFields.push({ key: comp, tag: "component", buf: [] });
        }
        continue;
      }

      const parent = activeFields[activeFields.length - 1];
      if (parent && parent.key === "image" && tagName === "url") {
        // Keep Meta <image><url>...</url></image> text inside `image` rather than capturing it as hotel `url`.
        continue;
      }

      if (XML_RECORD_FIELDS.has(tagName)) {
        activeFields.push({
          key: tagName,
          tag: tagName,
          buf: [],
          isAddress: tagName === "address",
        });
      }
      continue;
    }

    // Closing tag
    if (inRecord && tagName === recordTag) {
      if (rows.length >= MAX_XML_RECORDS) {
        throw new Error(`XML feed exceeds the ${MAX_XML_RECORDS} record limit.`);
      }
      rows.push(currentRecord);
      rowLines.push(recordStartLine);
      inRecord = false;
      currentRecord = {};
      activeFields = [];
      continue;
    }

    if (inRecord && activeFields.length > 0) {
      let matchIdx = -1;
      for (let k = activeFields.length - 1; k >= 0; k--) {
        if (activeFields[k]!.tag === tagName) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx !== -1) {
        const closed = activeFields[matchIdx]!;
        activeFields.length = matchIdx;
        const val = closed.buf.join(" ").replace(/\s+/g, " ").trim();
        if (val) {
          if (!(structuredTarget && closed.isAddress && closed.hasChildComponent)) {
            if (!currentRecord[closed.key]) currentRecord[closed.key] = val;
          }
          const newParent = activeFields[activeFields.length - 1];
          if (
            newParent &&
            !(structuredTarget && newParent.isAddress && closed.tag === "component")
          ) {
            newParent.buf.push(val);
          }
        }
      }
    }
  }

  if (inRecord) {
    throw new Error(
      `Malformed XML: unclosed <${recordTag}> record starting at line ${recordStartLine}.`,
    );
  }
  if (!rows.length) throw new Error("No feed records found in XML.");
  return { rows, rowLines };
}

function looksLikeNdjson(input: string) {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    lines.length < 2 ||
    !lines
      .slice(0, Math.min(lines.length, 5))
      .every((line) => line.startsWith("{") && line.endsWith("}"))
  )
    return false;
  try {
    return lines.slice(0, Math.min(lines.length, 5)).every((line) => {
      const parsed = JSON.parse(line);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed);
    });
  } catch {
    return false;
  }
}

export function detectFeedFormat(content: string, hint?: string): FeedFormat {
  const input = content.trim();
  if (!input) throw new Error("Feed is empty.");
  const chosen = (hint || "").trim().toLowerCase();
  if (chosen && chosen !== "auto") {
    const map: Record<string, FeedFormat> = {
      json: "JSON",
      xml: "XML",
      csv: "CSV",
      tsv: "TSV",
      ndjson: "NDJSON",
      jsonl: "NDJSON",
    };
    if (map[chosen]) return map[chosen];
  }
  if (looksLikeNdjson(input)) return "NDJSON";
  if (input.startsWith("{") || input.startsWith("[")) return "JSON";
  if (input.startsWith("<")) return "XML";
  const firstLine = input.split(/\r?\n/, 1)[0] || "";
  return firstLine.split("\t").length > firstLine.split(",").length ? "TSV" : "CSV";
}

export function parseFeed(
  content: string,
  target: FeedTarget,
  format?: string,
): {
  format: FeedFormat;
  delimiter?: string;
  duplicateHeaders?: string[];
  columnMismatchRows?: number[];
  rows: FeedRecord[];
  rowLines?: number[];
} {
  const leadingWhitespaceLen = content.length - content.trimStart().length;
  const lineOffset = countNewlines(content, 0, leadingWhitespaceLen);
  const input = content.trim();
  const detected = detectFeedFormat(input, format);
  if (detected === "JSON") return { format: detected, rows: parseJson(input) };
  if (detected === "NDJSON") {
    const parsed = parseNdjson(input);
    if (parsed.rows.length > MAX_FEED_RECORDS) throw new Error("too_many_records");
    return {
      format: detected,
      rows: parsed.rows,
      rowLines: parsed.rowLines.map((l) => l + lineOffset),
    };
  }
  if (detected === "XML") {
    const parsed = parseXml(input, target);
    return {
      format: detected,
      rows: parsed.rows,
      rowLines: parsed.rowLines.map((l) => l + lineOffset),
    };
  }
  const delimiter = detected === "TSV" ? "\t" : detectDelimiter(input);
  const parsed = parseDelimitedRecords(input, delimiter);
  if (parsed.headers.length > MAX_CSV_COLUMNS) throw new Error("too_many_columns");
  if (parsed.records.length > MAX_FEED_RECORDS) throw new Error("too_many_records");
  return {
    format: detected,
    delimiter: parsed.delimiter,
    duplicateHeaders: parsed.duplicateHeaders,
    columnMismatchRows: parsed.columnMismatchRows,
    rows: parsed.records,
    rowLines: parsed.rowLines.map((l) => l + lineOffset),
  };
}

function rowsMissing(rows: FeedRecord[], names: readonly string[]) {
  return rows
    .map((row, index) => (hasValue(getValue(row, names)) ? -1 : index))
    .filter((index) => index >= 0);
}
function validUrl(value: unknown) {
  if (!hasValue(value)) return false;
  try {
    return ["http:", "https:"].includes(
      new URL(String(Array.isArray(value) ? value[0] : value)).protocol,
    );
  } catch {
    return false;
  }
}
function validPhone(value: unknown) {
  if (!hasValue(value)) return false;
  const compact = String(value)
    .trim()
    .replace(/[\s().-]+/g, "");
  return /^\+?\d{7,15}$/.test(compact);
}
function validStarRating(value: unknown) {
  if (!hasValue(value)) return false;
  const n = Number(String(value).trim());
  return Number.isFinite(n) && n >= 0 && n <= 5 && Math.round(n * 2) === n * 2;
}
function validPriceValue(value: unknown) {
  if (!hasValue(value)) return false;
  const raw = String(value).trim();
  if (/^\d+(?:[.,]\d{1,2})?\s+[A-Z]{3}$/.test(raw)) return true;
  if (/^[A-Z]{3}\s+\d+(?:[.,]\d{1,2})?$/.test(raw)) return true;
  const num = Number(raw.replace(",", "."));
  return Number.isFinite(num) && num > 0;
}
function addCoverage(rows: FeedRecord[], defs: readonly (readonly [string, readonly string[]])[]) {
  return Object.fromEntries(
    defs.map(([label, names]) => {
      const missing = rowsMissing(rows, names);
      return [label, { present: rows.length - missing.length, missing: missing.length }];
    }),
  );
}

export function normalizeHotelRecords(
  content: string,
  format?: string,
  target: FeedTarget = "hotel_master_data",
): { format: FeedFormat; records: CanonicalHotelRecord[] } {
  const parsed = parseFeed(content, target, format);
  return {
    format: parsed.format,
    records: parsed.rows.map((row, index) => ({
      sourceIndex: index,
      id: getValue(row, aliases.id),
      name: getValue(row, aliases.name),
      description: getValue(row, aliases.description),
      address: getValue(row, aliases.address),
      city: getValue(row, aliases.city),
      province: getValue(row, aliases.province),
      postalCode: getValue(row, aliases.postal),
      country: getValue(row, aliases.country),
      neighborhood: getValue(row, aliases.neighborhood),
      phone: getValue(row, aliases.phone),
      latitude: getValue(row, aliases.latitude),
      longitude: getValue(row, aliases.longitude),
      link: getValue(row, aliases.link),
      image: getValue(row, aliases.image),
      price: getValue(row, aliases.price),
      currency: getValue(row, aliases.currency),
      availability: getValue(row, aliases.availability),
      brand: getValue(row, aliases.brand),
      category: getValue(row, aliases.category),
      starRating: getValue(row, aliases.star),
      amenities: getValue(row, aliases.amenities),
    })),
  };
}

export const platformResources: Record<
  FeedTarget,
  { title: string; description: string; formats: string[]; mode: string; officialDocs?: string }
> = {
  wego: {
    title: "Wego Hotel Feed",
    description:
      "Static hotel feed pre-check based on Wego's published hotel integration requirements.",
    formats: ["JSON", "XML", "CSV"],
    mode: "published-contract",
    officialDocs: "https://developers.wego.com/docs/provider/hotels-integration-requirements/",
  },
  google_hotel_center: {
    title: "Google Hotel Center Hotel List",
    description: "Static Hotel List pre-check for Google Hotel Center property inventory.",
    formats: ["CSV", "XML"],
    mode: "published-contract",
    officialDocs: "https://support.google.com/hotelprices/answer/9218458?hl=en",
  },
  trivago: {
    title: "trivago FastConnect Hotel Data",
    description:
      "Hotel inventory feed pre-check based on trivago FastConnect's published Hotel Data contract.",
    formats: ["CSV", "JSON"],
    mode: "published-contract",
    officialDocs: "https://developer.trivago.com/fastconnect/hotel-data.html",
  },
  meta_catalog: {
    title: "Meta Hotel Catalog Feed (2027 Contract)",
    description:
      "Published-contract pre-check for Meta Hotel Ads catalogs (CSV, TSV, XML), including enhanced-catalog migration checks ahead of the Feb 10, 2027 legacy cutoff.",
    formats: ["CSV", "TSV", "XML"],
    mode: "published-contract",
    officialDocs:
      "https://developers.facebook.com/documentation/ads-commerce/marketing-api/hotel-ads/catalog",
  },
  criteo: {
    title: "Criteo Catalog Feed",
    description:
      "Catalog import/readiness and data-quality pre-check with mapping-friendly aliases.",
    formats: ["JSON", "XML", "CSV", "TSV"],
    mode: "readiness",
    officialDocs:
      "https://help.criteo.com/kb/guide/en/about-product-catalog-HuVC8b4c4e/Steps/3316715",
  },
  hotel_master_data: {
    title: "Hotel Master Data",
    description: "Platform-independent hotel master-data quality audit.",
    formats: ["JSON", "XML", "CSV", "TSV", "NDJSON"],
    mode: "generic-quality",
  },
};

export const platformRequirements: Record<FeedTarget, PlatformRequirement[]> = {
  wego: [
    { field: "id", label: "Property ID", level: "required" },
    { field: "name", label: "Property Name", level: "required" },
    { field: "address", label: "Property Address", level: "required" },
    { field: "city", label: "City", level: "required" },
    { field: "country", label: "Country", level: "required" },
    { field: "latitude", label: "Latitude", level: "required" },
    { field: "longitude", label: "Longitude", level: "required" },
  ],
  google_hotel_center: [
    { field: "id", label: "Hotel ID", level: "required" },
    { field: "name", label: "Hotel name", level: "required" },
    { field: "country", label: "Uppercase 2-letter country code", level: "required" },
    {
      field: "address",
      label: "Freeform address or complete structured address",
      level: "required",
    },
    { field: "phone_or_geo", label: "Phone or latitude + longitude", level: "required" },
    {
      field: "phone_and_geo",
      label: "Phone and coordinates together",
      level: "recommended",
      note: "Recommended for matching quality.",
    },
  ],
  trivago: [
    { field: "id", label: "partner_reference", level: "required" },
    { field: "name", label: "name", level: "required" },
    { field: "address", label: "address / street", level: "required" },
    { field: "postalCode", label: "postcode / postal_code", level: "required" },
    { field: "city", label: "city", level: "required" },
    { field: "country", label: "country", level: "required" },
    { field: "category", label: "accommodation type", level: "required", formats: ["CSV"] },
    { field: "starRating", label: "category / star category", level: "required", formats: ["CSV"] },
    { field: "latitude", label: "latitude", level: "required" },
    { field: "longitude", label: "longitude", level: "required" },
    { field: "province", label: "state", level: "required", note: "Required for US hotels." },
  ],
  meta_catalog: [
    { field: "id", label: "hotel_id (max 100 chars, unique)", level: "required" },
    { field: "name", label: "name", level: "required" },
    { field: "description", label: "description (max 5000 chars)", level: "required" },
    { field: "link", label: "url", level: "required" },
    {
      field: "image",
      label: "image[0].url (JPG/GIF/PNG, min 500x500 px)",
      level: "required",
    },
    { field: "address", label: "address.addr1", level: "required" },
    { field: "city", label: "address.city", level: "required" },
    { field: "province", label: "address.region", level: "required" },
    { field: "country", label: "address.country", level: "required" },
    { field: "neighborhood", label: "neighborhood[0]", level: "required" },
    { field: "latitude", label: "latitude", level: "required" },
    { field: "longitude", label: "longitude", level: "required" },
    {
      field: "postalCode",
      label: "address.postal_code",
      level: "recommended",
      note: "Required for countries with a postal code system.",
    },
    {
      field: "starRating",
      label: "star_rating (whole numbers or halves)",
      level: "recommended",
    },
  ],
  criteo: [
    { field: "id", label: "Catalog ID", level: "required" },
    { field: "name", label: "Name/title", level: "recommended" },
    { field: "link", label: "Landing URL", level: "recommended" },
    { field: "image", label: "Image", level: "recommended" },
    { field: "description", label: "Description", level: "recommended" },
  ],
  hotel_master_data: [
    { field: "id", label: "ID", level: "required" },
    { field: "name", label: "Name", level: "required" },
    { field: "address", label: "Address", level: "required" },
    { field: "city", label: "City", level: "required" },
    { field: "country", label: "Country", level: "required" },
    { field: "phone", label: "Phone", level: "recommended" },
    { field: "latitude", label: "Latitude", level: "recommended" },
    { field: "longitude", label: "Longitude", level: "recommended" },
    { field: "link", label: "Website", level: "recommended" },
    { field: "image", label: "Images", level: "recommended" },
  ],
};

export function comparePlatformRequirements(targets: readonly FeedTarget[] = feedTargets) {
  return targets.map((target) => ({
    target,
    ...platformResources[target],
    requirements: platformRequirements[target],
  }));
}

export function suggestFeedFixes(result: FeedValidationResult) {
  const seen = new Set<string>();
  return result.issues
    .filter((issue) => issue.level !== "info")
    .map((issue) => {
      let action = "Review the affected records and correct the source data.";
      if (issue.code.startsWith("MISSING_"))
        action = "Populate the missing field in the affected records before publishing the feed.";
      else if (issue.code === "DUPLICATE_ID")
        action =
          "Assign a stable unique identifier to every property and remove duplicate identifiers.";
      else if (issue.code === "INVALID_COORDINATES")
        action =
          "Provide latitude between -90 and 90 and longitude between -180 and 180 as a complete pair.";
      else if (issue.code === "INVALID_COUNTRY")
        action = "Normalize country values to the format required by the target platform.";
      else if (issue.code === "INVALID_URL" || issue.code === "INVALID_IMAGE_URL")
        action = "Replace invalid URLs with absolute http/https URLs.";
      else if (issue.code === "INVALID_PHONE")
        action =
          "Format phone numbers with international digits (e.g. +90 212 555 0100) and remove non-numeric text.";
      else if (issue.code === "SEMICOLON_DELIMITER_DETECTED")
        action =
          "Re-export the spreadsheet as UTF-8 comma-delimited CSV (,) before uploading to hotel metasearch channels.";
      else if (issue.code === "MISSING_PHONE_OR_GEO")
        action =
          "Provide a phone number or a complete latitude/longitude pair; providing both improves matching.";
      const key = issue.code + action;
      if (seen.has(key)) return null;
      seen.add(key);
      return {
        code: issue.code,
        level: issue.level,
        affectedRows: issue.rows?.length ?? 0,
        action,
      };
    })
    .filter(Boolean);
}

export const DEFAULT_FEED_VALIDATION_MAX_CHARS = 2_000_000;
export const MAX_FEED_VALIDATION_CHARS = 20_000_000;

export type ValidateFeedOptions = {
  maxChars?: number;
};

export function validateFeed(
  target: FeedTarget,
  content: string,
  format?: string,
  options?: ValidateFeedOptions,
): FeedValidationResult {
  const rawLimit = options?.maxChars ?? DEFAULT_FEED_VALIDATION_MAX_CHARS;
  const maxChars = Math.min(Math.max(1, Math.floor(rawLimit)), MAX_FEED_VALIDATION_CHARS);
  if (content.length > maxChars) {
    const label =
      maxChars >= 1_000_000
        ? `${Number((maxChars / 1_000_000).toFixed(1))} MB`
        : `${maxChars} bytes`;
    throw new Error(`Feed exceeds the ${label} validation limit.`);
  }
  const parsed = parseFeed(content, target, format);
  const rows = parsed.rows;
  const issues: FeedIssue[] = [];
  if ("delimiter" in parsed && parsed.delimiter === ";") {
    issues.push({
      level: "warning",
      code: "SEMICOLON_DELIMITER_DETECTED",
      message:
        "Semicolon (;) delimiter detected (typical of Turkish/European Excel exports). Records were parsed for inspection, but most hotel feed endpoints require standard comma-separated UTF-8 CSV (,).",
    });
  }
  if (parsed.duplicateHeaders?.length) {
    issues.push({
      level: "warning",
      code: "DUPLICATE_HEADER",
      message: `Duplicate or colliding delimited column headers detected (${parsed.duplicateHeaders.slice(0, 5).join(", ")}); later columns overwrite earlier values.`,
    });
  }
  if (parsed.columnMismatchRows?.length) {
    issues.push({
      level: "warning",
      code: "CSV_COLUMN_MISMATCH",
      message: `Column count does not match header count in ${parsed.columnMismatchRows.length} row(s).`,
      rows: parsed.columnMismatchRows,
    });
  }
  const allowedFormats = platformResources[target].formats;
  if (
    target !== "meta_catalog" &&
    target !== "hotel_master_data" &&
    !allowedFormats.includes(parsed.format)
  ) {
    issues.push({
      level: "warning",
      code: "UNSUPPORTED_FORMAT",
      message: `${platformResources[target].title} documents ${allowedFormats.join(", ")}; standalone ${parsed.format} is not listed as a primary supported feed format.`,
    });
  }
  if (!rows.length)
    issues.push({ level: "error", code: "NO_RECORDS", message: "No feed records detected." });
  const duplicates = duplicateRows(rows, aliases.id);
  if (duplicates.length)
    issues.push({
      level: "error",
      code: "DUPLICATE_ID",
      message: `Duplicate IDs detected in ${duplicates.length} record(s).`,
      rows: duplicates,
    });
  const badCoords = invalidCoordinateRows(rows, aliases.latitude, aliases.longitude);
  const badCoordSet = new Set(badCoords);
  if (badCoords.length)
    issues.push({
      level: "error",
      code: "INVALID_COORDINATES",
      message: `Invalid or incomplete coordinates in ${badCoords.length} record(s).`,
      rows: badCoords,
    });

  const requireField = (
    code: string,
    label: string,
    names: readonly string[],
    level: "error" | "warning" = "error",
  ) => {
    const missing = rowsMissing(rows, names);
    if (missing.length)
      issues.push({
        level,
        code,
        message: `${label} missing in ${missing.length}/${rows.length} record(s).`,
        rows: missing,
      });
    return missing.length;
  };
  let weightedMissing = 0,
    weightedTotal = Math.max(1, rows.length);

  if (target === "wego") {
    const required: [
      [string, string, readonly string[]],
      ...Array<[string, string, readonly string[]]>,
    ] = [
      ["MISSING_ID", "Property ID", aliases.id],
      ["MISSING_NAME", "Property name", aliases.name],
      ["MISSING_ADDRESS", "Property address", aliases.address],
      ["MISSING_CITY", "City", aliases.city],
      ["MISSING_COUNTRY", "Country", aliases.country],
      ["MISSING_LATITUDE", "Latitude", aliases.latitude],
      ["MISSING_LONGITUDE", "Longitude", aliases.longitude],
    ];
    weightedTotal = Math.max(1, rows.length * required.length);
    for (const [code, label, names] of required)
      weightedMissing += requireField(code, label, names);
    const badWegoCountry = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.country);
        if (!hasValue(raw)) return -1;
        return /^[A-Z]{2}$/.test(String(raw).trim()) ? -1 : index;
      })
      .filter((index) => index >= 0);
    weightedMissing += badWegoCountry.length;
    if (badWegoCountry.length)
      issues.push({
        level: "error",
        code: "INVALID_COUNTRY",
        message: `Country code must be an uppercase ISO 3166-1 alpha-2 code (e.g. TR, US) in ${badWegoCountry.length}/${rows.length} record(s).`,
        rows: badWegoCountry,
      });
  } else if (target === "google_hotel_center") {
    weightedTotal = Math.max(1, rows.length * 5);
    weightedMissing +=
      requireField("MISSING_ID", "Hotel ID", aliases.id) +
      requireField("MISSING_NAME", "Hotel name", aliases.name);
    const badCountry = rows
      .map((row, index) =>
        /^[A-Z]{2}$/.test(String(getValue(row, aliases.country) ?? "").trim()) ? -1 : index,
      )
      .filter((index) => index >= 0);
    weightedMissing += badCountry.length;
    if (badCountry.length)
      issues.push({
        level: "error",
        code: "INVALID_COUNTRY",
        message: `Uppercase two-letter country code missing or invalid in ${badCountry.length}/${rows.length} record(s).`,
        rows: badCountry,
      });
    const badAddress = rows
      .map((row, index) =>
        hasValue(getValue(row, ["address", "property_address"])) ||
        (hasValue(
          getValue(row, ["addr1", "address1", "street_address", "address.addr1", "street"]),
        ) &&
          hasValue(getValue(row, aliases.city)) &&
          hasValue(getValue(row, aliases.province)) &&
          hasValue(getValue(row, aliases.postal)))
          ? -1
          : index,
      )
      .filter((index) => index >= 0);
    weightedMissing += badAddress.length;
    if (badAddress.length)
      issues.push({
        level: "error",
        code: "MISSING_ADDRESS",
        message: `Physical address incomplete in ${badAddress.length}/${rows.length} record(s).`,
        rows: badAddress,
      });
    const badPhone = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.phone);
        return hasValue(raw) && !validPhone(raw) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badPhone.length)
      issues.push({
        level: "error",
        code: "INVALID_PHONE",
        message: `Invalid phone number format in ${badPhone.length}/${rows.length} record(s); expected international digits (e.g. +90 212 555 0100).`,
        rows: badPhone,
      });
    const noContact = rows
      .map((row, index) =>
        validPhone(getValue(row, aliases.phone)) ||
        (hasValue(getValue(row, aliases.latitude)) &&
          hasValue(getValue(row, aliases.longitude)) &&
          !badCoordSet.has(index))
          ? -1
          : index,
      )
      .filter((index) => index >= 0);
    weightedMissing += noContact.length;
    if (noContact.length)
      issues.push({
        level: "error",
        code: "MISSING_PHONE_OR_GEO",
        message: `Valid phone or latitude+longitude missing in ${noContact.length}/${rows.length} record(s).`,
        rows: noContact,
      });
    const badGoogleUrls = rows
      .map((row, index) => {
        const value = getValue(row, aliases.link);
        return hasValue(value) && !validUrl(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badGoogleUrls.length)
      issues.push({
        level: "warning",
        code: "INVALID_URL",
        message: `Invalid hotel website URL in ${badGoogleUrls.length}/${rows.length} record(s).`,
        rows: badGoogleUrls,
      });
    const badGoogleStars = rows
      .map((row, index) => {
        const value = getValue(row, aliases.star);
        return hasValue(value) && !validStarRating(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badGoogleStars.length)
      issues.push({
        level: "warning",
        code: "INVALID_STAR_RATING",
        message: `star_rating should be between 0 and 5 (whole or half steps) in ${badGoogleStars.length}/${rows.length} record(s).`,
        rows: badGoogleStars,
      });
    const badGooglePrices = rows
      .map((row, index) => {
        const value = getValue(row, aliases.price);
        return hasValue(value) && !validPriceValue(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badGooglePrices.length)
      issues.push({
        level: "warning",
        code: "INVALID_PRICE_FORMAT",
        message: `Unrecognized price value in ${badGooglePrices.length}/${rows.length} record(s); expected numeric amount or amount + ISO currency (e.g. 199.00 EUR).`,
        rows: badGooglePrices,
      });
    const missingRecommendedGeo = rows
      .map((row, index) =>
        hasValue(getValue(row, aliases.latitude)) && hasValue(getValue(row, aliases.longitude))
          ? -1
          : index,
      )
      .filter((index) => index >= 0);
    if (missingRecommendedGeo.length)
      issues.push({
        level: "info",
        code: "RECOMMENDED_GEO_MISSING",
        message: `Coordinates (latitude+longitude) are missing in ${missingRecommendedGeo.length}/${rows.length} record(s); Google recommends supplying both phone and coordinates for reliable property matching.`,
        rows: missingRecommendedGeo,
      });
  } else if (target === "trivago") {
    const baseRequired = [
      ["MISSING_ID", "partner_reference", aliases.id],
      ["MISSING_NAME", "Hotel name", aliases.name],
      ["MISSING_ADDRESS", "Address/street", aliases.address],
      ["MISSING_POSTCODE", "Postcode", aliases.postal],
      ["MISSING_CITY", "City", aliases.city],
      ["MISSING_COUNTRY", "Country", aliases.country],
      ["MISSING_LATITUDE", "Latitude", aliases.latitude],
      ["MISSING_LONGITUDE", "Longitude", aliases.longitude],
    ] as const;
    weightedTotal = Math.max(
      1,
      rows.length * (baseRequired.length + (parsed.format === "CSV" ? 2 : 0)),
    );
    for (const [code, label, names] of baseRequired)
      weightedMissing += requireField(code, label, names);
    if (parsed.format === "CSV") {
      weightedMissing += requireField("MISSING_ACCOMMODATION_TYPE", "Accommodation type", [
        "accommodation type",
        "accommodation_type",
        "property_type",
      ]);
      weightedMissing += requireField("MISSING_CATEGORY", "Hotel star category", [
        "category",
        "star_rating",
        "stars",
      ]);
    }
    const usMissingState = rows
      .map((row, index) => {
        const country = String(getValue(row, aliases.country) ?? "")
          .trim()
          .toUpperCase();
        return (country === "US" || country === "USA" || country === "UNITED STATES") &&
          !hasValue(getValue(row, aliases.province))
          ? index
          : -1;
      })
      .filter((index) => index >= 0);
    if (usMissingState.length) {
      weightedMissing += usMissingState.length;
      issues.push({
        level: "error",
        code: "MISSING_STATE_US",
        message: `State missing for ${usMissingState.length} US hotel record(s).`,
        rows: usMissingState,
      });
    }
    if (parsed.format === "JSON") {
      const badCountry = rows
        .map((row, index) =>
          /^[A-Z]{2}$/.test(
            String(getValue(row, aliases.country) ?? "")
              .trim()
              .toUpperCase(),
          )
            ? -1
            : index,
        )
        .filter((index) => index >= 0);
      if (badCountry.length)
        issues.push({
          level: "warning",
          code: "INVALID_COUNTRY",
          message: `trivago's JSON hotel-data contract describes country as an ISO 3166 code; ${badCountry.length} record(s) are not two-letter codes.`,
          rows: badCountry,
        });
    }
  } else if (target === "hotel_master_data") {
    const required = [
      ["MISSING_ID", "ID", aliases.id],
      ["MISSING_NAME", "Name", aliases.name],
      ["MISSING_ADDRESS", "Address", aliases.address],
      ["MISSING_CITY", "City", aliases.city],
      ["MISSING_COUNTRY", "Country", aliases.country],
    ] as const;
    weightedTotal = Math.max(1, rows.length * required.length);
    for (const [code, label, names] of required)
      weightedMissing += requireField(code, label, names);
  } else if (target === "meta_catalog") {
    const required = [
      ["MISSING_ID", "hotel_id", aliases.id],
      ["MISSING_NAME", "name", aliases.name],
      ["MISSING_DESCRIPTION", "description", aliases.description],
      ["MISSING_LINK", "url", aliases.link],
      ["MISSING_IMAGE", "image[0].url", aliases.image],
      ["MISSING_ADDRESS", "address.addr1", aliases.address],
      ["MISSING_CITY", "address.city", aliases.city],
      ["MISSING_REGION", "address.region", aliases.province],
      ["MISSING_COUNTRY", "address.country", aliases.country],
      ["MISSING_NEIGHBORHOOD", "neighborhood[0]", aliases.neighborhood],
      ["MISSING_LATITUDE", "latitude", aliases.latitude],
      ["MISSING_LONGITUDE", "longitude", aliases.longitude],
    ] as const;
    weightedTotal = Math.max(1, rows.length * required.length);
    for (const [code, label, names] of required)
      weightedMissing += requireField(code, label, names);
    if (!["CSV", "TSV", "XML"].includes(parsed.format))
      issues.push({
        level: "warning",
        code: "UNSUPPORTED_FORMAT",
        message: `Meta Hotel Catalog documents CSV, TSV and XML (<listings>/<listing>); standalone ${parsed.format} is not listed as a supported feed format.`,
      });
    const longIds = rows
      .map((row, index) =>
        String(getValue(row, aliases.id) ?? "").trim().length > 100 ? index : -1,
      )
      .filter((index) => index >= 0);
    if (longIds.length)
      issues.push({
        level: "error",
        code: "HOTEL_ID_TOO_LONG",
        message: `hotel_id exceeds Meta's 100-character limit in ${longIds.length} record(s).`,
        rows: longIds,
      });
    const longDescriptions = rows
      .map((row, index) =>
        String(getValue(row, aliases.description) ?? "").trim().length > 5000 ? index : -1,
      )
      .filter((index) => index >= 0);
    if (longDescriptions.length)
      issues.push({
        level: "error",
        code: "DESCRIPTION_TOO_LONG",
        message: `description exceeds Meta's 5000-character limit in ${longDescriptions.length} record(s).`,
        rows: longDescriptions,
      });
    const badLinks = rows
      .map((row, index) => {
        const value = getValue(row, aliases.link);
        return hasValue(value) && !validUrl(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badLinks.length)
      issues.push({
        level: "error",
        code: "INVALID_URL",
        message: `Invalid hotel landing URL in ${badLinks.length} record(s).`,
        rows: badLinks,
      });
    const badImages = rows
      .map((row, index) => {
        const value = getValue(row, aliases.image);
        return hasValue(value) && !validUrl(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badImages.length)
      issues.push({
        level: "error",
        code: "INVALID_IMAGE_URL",
        message: `Invalid image[0].url in ${badImages.length} record(s).`,
        rows: badImages,
      });
    requireField(
      "MISSING_POSTAL_CODE",
      "address.postal_code (required in countries with postal codes)",
      aliases.postal,
      "warning",
    );
    const badStars = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.star);
        if (!hasValue(raw)) return -1;
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 && n <= 5 && Math.round(n * 2) === n * 2 ? -1 : index;
      })
      .filter((index) => index >= 0);
    if (badStars.length)
      issues.push({
        level: "warning",
        code: "INVALID_STAR_RATING",
        message: `star_rating accepts only whole numbers and halves (e.g. 4 or 4.5); check ${badStars.length} record(s).`,
        rows: badStars,
      });
    const badPrices = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.price);
        if (!hasValue(raw)) return -1;
        return /^\d+(?:\.\d{1,2})?\s+[A-Z]{3}$/.test(String(raw).trim()) ? -1 : index;
      })
      .filter((index) => index >= 0);
    if (badPrices.length)
      issues.push({
        level: "warning",
        code: "INVALID_PRICE_FORMAT",
        message: `Meta price fields expect amount followed by a 3-letter ISO currency code (e.g. "199.00 EUR") in ${badPrices.length} record(s).`,
        rows: badPrices,
      });
    issues.push({
      level: "info",
      code: "META_2027_MIGRATION",
      message:
        "Legacy Meta hotel catalog management is blocked after Feb 10, 2027. Feed field names (hotel_id, name, address, etc.) stay unchanged on enhanced catalogs, while catalog, product set and feed IDs change. Image dimensions (min 500x500 px) are not fetched by this static validator.",
    });
  } else {
    weightedTotal = Math.max(1, rows.length * 5);
    weightedMissing += requireField("MISSING_ID", "Catalog ID", aliases.id);
    for (const [code, label, names] of [
      ["MISSING_NAME", "Name/title", aliases.name],
      ["MISSING_LINK", "Landing URL", aliases.link],
      ["MISSING_IMAGE", "Image", aliases.image],
      ["MISSING_DESCRIPTION", "Description", aliases.description],
    ] as const)
      weightedMissing += requireField(code, label, names, "warning");
    const badLinks = rows
      .map((row, index) => {
        const value = getValue(row, aliases.link);
        return hasValue(value) && !validUrl(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badLinks.length)
      issues.push({
        level: "warning",
        code: "INVALID_URL",
        message: `Invalid landing URL in ${badLinks.length} record(s).`,
        rows: badLinks,
      });
    const badImages = rows
      .map((row, index) => {
        const value = getValue(row, aliases.image);
        return hasValue(value) && !validUrl(value) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badImages.length)
      issues.push({
        level: "warning",
        code: "INVALID_IMAGE_URL",
        message: `Invalid image URL in ${badImages.length} record(s).`,
        rows: badImages,
      });
    issues.push({
      level: "info",
      code: "READINESS_ONLY",
      message:
        "This is a Criteo catalog import/readiness pre-check and intentionally supports field aliases/mapping.",
    });
  }

  // Cross-target optional consistency checks for populated country, star_rating, and price fields (#76).
  const hasIssueCode = (code: string) => issues.some((issue) => issue.code === code);
  if (!hasIssueCode("INVALID_COUNTRY") && target !== "wego" && target !== "google_hotel_center") {
    const badCountries = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.country);
        if (!hasValue(raw)) return -1;
        return /^[A-Z]{2}$/.test(String(raw).trim().toUpperCase()) ? -1 : index;
      })
      .filter((index) => index >= 0);
    if (badCountries.length)
      issues.push({
        level: "warning",
        code: "INVALID_COUNTRY",
        message: `Country code should be a two-letter ISO 3166-1 alpha-2 code (e.g. TR, US) in ${badCountries.length}/${rows.length} record(s).`,
        rows: badCountries,
      });
  }
  if (!hasIssueCode("INVALID_STAR_RATING")) {
    const badStars = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.star);
        return hasValue(raw) && !validStarRating(raw) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badStars.length)
      issues.push({
        level: "warning",
        code: "INVALID_STAR_RATING",
        message: `star_rating should be between 0 and 5 (whole or half steps) in ${badStars.length}/${rows.length} record(s).`,
        rows: badStars,
      });
  }
  if (!hasIssueCode("INVALID_PRICE_FORMAT")) {
    const badPrices = rows
      .map((row, index) => {
        const raw = getValue(row, aliases.price);
        return hasValue(raw) && !validPriceValue(raw) ? index : -1;
      })
      .filter((index) => index >= 0);
    if (badPrices.length)
      issues.push({
        level: "warning",
        code: "INVALID_PRICE_FORMAT",
        message: `Unrecognized price value in ${badPrices.length}/${rows.length} record(s); expected numeric amount or amount + ISO currency (e.g. 199.00 EUR).`,
        rows: badPrices,
      });
  }

  const coverage = addCoverage(rows, [
    ["id", aliases.id],
    ["name", aliases.name],
    ["description", aliases.description],
    ["address", aliases.address],
    ["city", aliases.city],
    ["country", aliases.country],
    ["phone", aliases.phone],
    ["latitude", aliases.latitude],
    ["longitude", aliases.longitude],
    ["link", aliases.link],
    ["image", aliases.image],
    ["price", aliases.price],
    ["currency", aliases.currency],
    ["availability", aliases.availability],
    ["brand", aliases.brand],
    ["category", aliases.category],
    ["star_rating", aliases.star],
    ["postal_code", aliases.postal],
    ["amenities", aliases.amenities],
  ]);
  const errorRowSet = new Set<number>();
  const formatErrorRowSet = new Set<number>();
  const warningIssueRowSet = new Set<number>();
  for (const issue of issues) {
    if (issue.level === "error") {
      for (const r of issue.rows || []) {
        errorRowSet.add(r);
        if (
          issue.code === "DUPLICATE_ID" ||
          issue.code === "INVALID_COORDINATES" ||
          issue.code === "INVALID_PHONE" ||
          issue.code === "INVALID_URL" ||
          issue.code === "INVALID_IMAGE_URL" ||
          issue.code === "HOTEL_ID_TOO_LONG" ||
          issue.code === "DESCRIPTION_TOO_LONG" ||
          issue.code === "MISSING_STATE_US"
        ) {
          formatErrorRowSet.add(r);
        }
      }
    } else if (issue.level === "warning") {
      for (const r of issue.rows || []) warningIssueRowSet.add(r);
    }
  }
  const rowDenom = Math.max(1, rows.length);
  const formatErrorPenalty = Math.min(35, Math.round((formatErrorRowSet.size / rowDenom) * 35));
  const warningPenalty = Math.min(15, Math.round((warningIssueRowSet.size / rowDenom) * 15));
  const globalWarningPenalty = issues.some(
    (issue) => issue.level === "warning" && (!issue.rows || issue.rows.length === 0),
  )
    ? 5
    : 0;
  const rawScore = Math.round(
    ((weightedTotal - weightedMissing) / weightedTotal) * 100 -
      formatErrorPenalty -
      warningPenalty -
      globalWarningPenalty,
  );
  // Keep scores realistic when a large share of rows contain hard errors (#15).
  const errorRatioCap =
    errorRowSet.size > 0
      ? Math.max(15, Math.round((1 - errorRowSet.size / rowDenom) * 100) + 25)
      : 100;
  const score = Math.max(0, Math.min(100, rawScore, errorRatioCap));
  const issuesWithHelp = issues.map((issue) => ({
    ...issue,
    helpUrl: issue.helpUrl || issueHelpUrl(target, issue.code),
  }));
  const validationResult: FeedValidationResult = {
    target,
    format: parsed.format,
    records: rows.length,
    score,
    issues: issuesWithHelp,
    coverage,
  };
  if (parsed.rowLines) resultRowLines.set(validationResult, parsed.rowLines);
  return validationResult;
}

const TARGET_TOOL_SLUG: Record<FeedTarget, string> = {
  google_hotel_center: "google-hotel-center-list-validator",
  wego: "wego-hotel-feed-validator",
  trivago: "trivago-hotel-data-validator",
  meta_catalog: "meta-catalog-readiness-checker",
  criteo: "criteo-catalog-feed-validator",
  hotel_master_data: "generic-hotel-master-data-validator",
};

export function issueHelpUrl(target: FeedTarget, code: string) {
  const slug = TARGET_TOOL_SLUG[target] || "hotel-feed-validator";
  return `https://metasearch.com.tr/en/tools/${slug}#issue-${encodeURIComponent(code.toLowerCase())}`;
}

export type FeedDiffSummary = {
  beforeFormat: FeedFormat;
  afterFormat: FeedFormat;
  beforeRecords: number;
  afterRecords: number;
  addedIds: string[];
  removedIds: string[];
  changedRecords: Array<{
    id: string;
    changedFields: string[];
  }>;
  truncated: boolean;
  targetComparison?: {
    target: FeedTarget;
    beforeScore: number;
    afterScore: number;
    scoreDelta: number;
    beforeErrors: number;
    afterErrors: number;
    errorDelta: number;
  };
};

const CANONICAL_DIFF_FIELDS = [
  "name",
  "description",
  "address",
  "city",
  "province",
  "postalCode",
  "country",
  "neighborhood",
  "phone",
  "latitude",
  "longitude",
  "link",
  "image",
  "price",
  "currency",
  "availability",
  "brand",
  "category",
  "starRating",
  "amenities",
] as const;

export function diffFeeds(
  beforeContent: string,
  afterContent: string,
  format?: string,
  target?: FeedTarget,
  options?: ValidateFeedOptions,
): FeedDiffSummary {
  const before = normalizeHotelRecords(beforeContent, format, target);
  const after = normalizeHotelRecords(afterContent, format, target);
  const indexById = (records: CanonicalHotelRecord[]) => {
    const map = new Map<string, CanonicalHotelRecord>();
    records.forEach((rec, idx) => {
      const key =
        rec.id !== undefined && rec.id !== null && String(rec.id).trim() !== ""
          ? String(rec.id).trim()
          : `#row-${idx + 1}`;
      map.set(key, rec);
    });
    return map;
  };
  const beforeMap = indexById(before.records);
  const afterMap = indexById(after.records);
  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const changedRecords: Array<{ id: string; changedFields: string[] }> = [];

  for (const [id, rec] of afterMap) {
    const prev = beforeMap.get(id);
    if (!prev) {
      addedIds.push(id);
      continue;
    }
    const changedFields: string[] = [];
    for (const field of CANONICAL_DIFF_FIELDS) {
      if (JSON.stringify(prev[field] ?? null) !== JSON.stringify(rec[field] ?? null)) {
        changedFields.push(field);
      }
    }
    if (changedFields.length > 0) changedRecords.push({ id, changedFields });
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) removedIds.push(id);
  }

  let targetComparison: FeedDiffSummary["targetComparison"];
  if (target) {
    const prevVal = validateFeed(target, beforeContent, format, options);
    const nextVal = validateFeed(target, afterContent, format, options);
    const beforeErrors = prevVal.issues.filter((i) => i.level === "error").length;
    const afterErrors = nextVal.issues.filter((i) => i.level === "error").length;
    targetComparison = {
      target,
      beforeScore: prevVal.score,
      afterScore: nextVal.score,
      scoreDelta: nextVal.score - prevVal.score,
      beforeErrors,
      afterErrors,
      errorDelta: afterErrors - beforeErrors,
    };
  }

  const MAX_ITEMS = 200;
  const truncated =
    addedIds.length > MAX_ITEMS ||
    removedIds.length > MAX_ITEMS ||
    changedRecords.length > MAX_ITEMS;

  return {
    beforeFormat: before.format,
    afterFormat: after.format,
    beforeRecords: before.records.length,
    afterRecords: after.records.length,
    addedIds: addedIds.slice(0, MAX_ITEMS),
    removedIds: removedIds.slice(0, MAX_ITEMS),
    changedRecords: changedRecords.slice(0, MAX_ITEMS),
    truncated,
    ...(targetComparison ? { targetComparison } : {}),
  };
}

const TARGET_FIELD_MAP: Record<FeedTarget, ReadonlyArray<[keyof CanonicalHotelRecord, string]>> = {
  google_hotel_center: [
    ["id", "id"],
    ["name", "name"],
    ["address", "address"],
    ["city", "city"],
    ["province", "province"],
    ["postalCode", "postal_code"],
    ["country", "country"],
    ["phone", "phone"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
  ],
  wego: [
    ["id", "hotel_id"],
    ["name", "name"],
    ["address", "address"],
    ["city", "city"],
    ["country", "country_code"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
    ["starRating", "star_rating"],
    ["phone", "phone"],
    ["link", "url"],
    ["image", "image_url"],
    ["description", "description"],
  ],
  trivago: [
    ["id", "partner_reference"],
    ["name", "name"],
    ["address", "street"],
    ["city", "city"],
    ["postalCode", "postal_code"],
    ["country", "country"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
    ["phone", "phone"],
    ["link", "url"],
    ["category", "accommodation_type"],
    ["starRating", "star_rating"],
  ],
  meta_catalog: [
    ["id", "hotel_id"],
    ["name", "name"],
    ["description", "description"],
    ["address", "address.addr1"],
    ["city", "address.city"],
    ["province", "address.region"],
    ["postalCode", "address.postal_code"],
    ["country", "address.country"],
    ["neighborhood", "neighborhood[0]"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
    ["link", "url"],
    ["image", "image[0].url"],
    ["brand", "brand"],
    ["starRating", "star_rating"],
    ["price", "base_price"],
  ],
  criteo: [
    ["id", "id"],
    ["name", "title"],
    ["description", "description"],
    ["link", "link"],
    ["image", "image_link"],
    ["price", "price"],
    ["availability", "availability"],
    ["brand", "brand"],
    ["category", "product_type"],
  ],
  hotel_master_data: [
    ["id", "id"],
    ["name", "name"],
    ["description", "description"],
    ["address", "address"],
    ["city", "city"],
    ["province", "province"],
    ["postalCode", "postal_code"],
    ["country", "country"],
    ["phone", "phone"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
    ["link", "url"],
    ["image", "image_url"],
    ["starRating", "star_rating"],
    ["brand", "brand"],
    ["amenities", "amenities"],
  ],
};

export type MappedFeedResult = {
  target: FeedTarget;
  sourceFormat: FeedFormat;
  recordCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  columns: string[];
  records: Array<Record<string, unknown>>;
  unpopulatedTargetFields: string[];
};

export function mapFeedToTarget(
  target: FeedTarget,
  content: string,
  format?: string,
  offset = 0,
  limit = 100,
): MappedFeedResult {
  const normalized = normalizeHotelRecords(content, format, target);
  const mapping = TARGET_FIELD_MAP[target];
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const slice = normalized.records.slice(safeOffset, safeOffset + safeLimit);
  const populated = new Set<string>();

  const records = slice.map((rec) => {
    const out: Record<string, unknown> = {};
    for (const [canonicalKey, targetField] of mapping) {
      const val = rec[canonicalKey];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        out[targetField] = val;
        populated.add(targetField);
      } else {
        out[targetField] = null;
      }
    }
    return out;
  });

  const columns = mapping.map(([, field]) => field);
  const unpopulatedTargetFields = columns.filter((col) => !populated.has(col));

  return {
    target,
    sourceFormat: normalized.format,
    recordCount: normalized.records.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + slice.length < normalized.records.length,
    columns,
    records,
    unpopulatedTargetFields,
  };
}

export function formatFeedValidationSarif(
  input: FeedValidationResult | FeedValidationResult[],
  sourceUri = "feed",
  driverVersion = "0.2.0",
): Record<string, unknown> {
  const list = Array.isArray(input) ? input : [input];
  const sarifLevel = (level: FeedIssue["level"]) =>
    level === "error" ? "error" : level === "warning" ? "warning" : "note";
  const normalizedArtifactUri =
    sourceUri === "-"
      ? "stdin-feed"
      : /^https?:\/\//i.test(sourceUri)
        ? sourceUri
            .replace(/^https?:\/\//i, "")
            .replace(/[^a-z0-9._/-]/gi, "_")
            .replace(/^\/+/, "") || "remote-feed"
        : sourceUri;
  const seenRuleIds = new Set<string>();
  const rules: Array<Record<string, unknown>> = [];
  const results: Array<Record<string, unknown>> = [];

  for (const result of list) {
    const rowLines = resultRowLines.get(result);
    const isDelimited = result.format === "CSV" || result.format === "TSV";
    const isNdjson = result.format === "NDJSON";
    const isXml = result.format === "XML";
    const hasPhysicalLines = Boolean(rowLines && rowLines.length > 0);

    for (const issue of result.issues) {
      const ruleId = `${result.target}/${issue.code}`;
      if (!seenRuleIds.has(ruleId)) {
        seenRuleIds.add(ruleId);
        rules.push({
          id: ruleId,
          name: issue.code,
          shortDescription: { text: issue.message },
          helpUri: issue.helpUrl || issueHelpUrl(result.target, issue.code),
          defaultConfiguration: { level: sarifLevel(issue.level) },
        });
      }

      const hasRows = Boolean(issue.rows && issue.rows.length > 0);
      const rows = hasRows ? issue.rows!.slice(0, 50) : [0];
      for (const rowIndex of rows) {
        const mappedLine = hasRows ? rowLines?.[rowIndex] : undefined;
        const startLine = !hasRows
          ? 1
          : mappedLine !== undefined
            ? mappedLine
            : isDelimited
              ? rowIndex + 2
              : isNdjson
                ? rowIndex + 1
                : 1;
        const location: Record<string, unknown> = {
          physicalLocation: {
            artifactLocation: { uri: normalizedArtifactUri },
            region: { startLine },
          },
        };
        if (hasRows && !isDelimited && !isNdjson && !(isXml && hasPhysicalLines)) {
          location.logicalLocations = [{ name: `record[${rowIndex}]`, kind: "member" }];
        }
        results.push({
          ruleId,
          level: sarifLevel(issue.level),
          message: {
            text:
              hasRows && !isDelimited && !isNdjson && !(isXml && hasPhysicalLines)
                ? `${issue.message} (record #${rowIndex + 1})`
                : issue.message,
          },
          partialFingerprints: {
            primaryLocationLineHash: `feed-validator:${ruleId}:${normalizedArtifactUri}:${rowIndex}:${startLine}`,
          },
          ...(normalizedArtifactUri !== sourceUri ? { properties: { sourceUri } } : {}),
          locations: [location],
        });
      }
    }
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "@metasearch/feed-validator",
            version: driverVersion,
            informationUri: "https://metasearch.com.tr/en/tools/hotel-feed-validator",
            rules,
          },
        },
        results,
      },
    ],
  };
}
