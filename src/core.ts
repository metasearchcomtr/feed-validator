export type FeedRecord = Record<string, unknown>;

export function hasValue(value: unknown) {
  return !(value === undefined || value === null || String(value).trim() === "");
}

export function normalizedKey(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function findKey(record: FeedRecord, names: readonly string[]) {
  const keys = new Map(Object.keys(record).map((key) => [normalizedKey(key), key]));
  for (const name of names) {
    const key = keys.get(normalizedKey(name));
    if (key) return key;
  }
}

export function getValue(record: FeedRecord, names: readonly string[]) {
  const key = findKey(record, names);
  return key ? record[key] : undefined;
}

export function splitDelimitedWithLines(
  input: string,
  delimiter = ",",
): { rows: string[][]; rowLines: number[] } {
  if (delimiter.length !== 1) throw new Error("Delimiter must be one character.");
  const rows: string[][] = [];
  const rowLines: number[] = [];
  let row: string[] = [];
  let current = "";
  let quoted = false;
  let line = 1;
  let rowStartLine = 1;
  let inRow = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (!inRow && ch !== "\r" && ch !== "\n") {
      inRow = true;
      rowStartLine = line;
    }
    if (ch === '"') {
      if (quoted && input[i + 1] === '"') {
        current += '"';
        i++;
      } else quoted = !quoted;
      continue;
    }
    if (ch === delimiter && !quoted) {
      row.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      if (quoted) {
        current += "\n";
        line++;
        continue;
      }
      row.push(current.trim());
      current = "";
      if (row.some((value) => value !== "")) {
        rows.push(row);
        rowLines.push(rowStartLine);
      }
      row = [];
      inRow = false;
      line++;
      continue;
    }
    current += ch;
  }
  if (quoted) throw new Error("Delimited file contains an unclosed quoted value.");
  row.push(current.trim());
  if (row.some((value) => value !== "")) {
    rows.push(row);
    rowLines.push(rowStartLine);
  }
  return { rows, rowLines };
}

export function splitDelimited(input: string, delimiter = ",") {
  return splitDelimitedWithLines(input, delimiter).rows;
}

export function detectDelimiter(input: string) {
  const firstLine = input.split(/\r?\n/, 1)[0] || "";
  const comma = (firstLine.match(/,/g) || []).length;
  const tab = (firstLine.match(/\t/g) || []).length;
  const semicolon = (firstLine.match(/;/g) || []).length;
  if (tab > comma && tab >= semicolon && tab > 0) return "\t";
  if (semicolon > comma && semicolon > 0) return ";";
  return ",";
}

export function parseDelimitedRecords(input: string, delimiter = detectDelimiter(input)) {
  const { rows, rowLines } = splitDelimitedWithLines(input, delimiter);
  if (rows.length < 2) throw new Error("Delimited feed needs a header and at least one data row.");
  const headers = rows[0] ?? [];
  const data = rows.slice(1);
  const seenHeaders = new Set<string>();
  const duplicateHeaders: string[] = [];
  for (const header of headers) {
    const key = normalizedKey(header);
    if (!key) continue;
    if (seenHeaders.has(key)) {
      if (!duplicateHeaders.includes(header)) duplicateHeaders.push(header);
    } else {
      seenHeaders.add(key);
    }
  }
  const columnMismatchRows: number[] = [];
  const records = data.map((values, rowIndex) => {
    if (values.length !== headers.length) columnMismatchRows.push(rowIndex);
    return Object.fromEntries(
      headers.map((header, index) => [header, values[index] ?? ""]),
    ) as FeedRecord;
  });
  return {
    delimiter,
    headers,
    duplicateHeaders,
    columnMismatchRows,
    rowLines: rowLines.slice(1),
    records,
  };
}

export function parseCsvRecords(input: string) {
  return parseDelimitedRecords(input, ",");
}

export function duplicateRows(records: FeedRecord[], aliases: readonly string[]) {
  const map = new Map<string, number[]>();
  records.forEach((record, index) => {
    const id = String(getValue(record, aliases) ?? "").trim();
    if (!id) return;
    const existing = map.get(id);
    if (existing) existing.push(index);
    else map.set(id, [index]);
  });
  return [...map.values()].filter((rows) => rows.length > 1).flat();
}

export function invalidCoordinateRows(
  records: FeedRecord[],
  latitudeAliases: readonly string[],
  longitudeAliases: readonly string[],
) {
  return records
    .map((record, index) => {
      const latRaw = getValue(record, latitudeAliases),
        lngRaw = getValue(record, longitudeAliases);
      if (!hasValue(latRaw) && !hasValue(lngRaw)) return -1;
      if (!hasValue(latRaw) || !hasValue(lngRaw)) return index;
      const lat = Number(latRaw),
        lng = Number(lngRaw);
      return Number.isFinite(lat) &&
        lat >= -90 &&
        lat <= 90 &&
        Number.isFinite(lng) &&
        lng >= -180 &&
        lng <= 180
        ? -1
        : index;
    })
    .filter((index) => index >= 0);
}
