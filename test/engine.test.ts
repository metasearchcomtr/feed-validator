import test from "node:test";
import assert from "node:assert/strict";
import {
  detectFeedFormat,
  diffFeeds,
  formatFeedValidationSarif,
  mapFeedToTarget,
  normalizeHotelRecords,
  platformResources,
  validateFeed,
} from "../src/engine.js";

test("detects CSV and validates Wego feed with helpUrl on issues", () => {
  const csv =
    "id,name,address,city,country,latitude,longitude\n1,Hotel One,Main St,Istanbul,TR,41.01,28.97";
  assert.equal(detectFeedFormat(csv), "CSV");
  const result = validateFeed("wego", csv);
  assert.equal(result.score, 100);
  assert.equal(result.issues.filter((i) => i.level === "error").length, 0);
});

test("trivago CSV requires accommodation type and category", () => {
  const csv =
    "partner_reference,name,street,postcode,city,country,latitude,longitude\n1,Hotel One,Main St,34000,Istanbul,TR,41.01,28.97";
  const result = validateFeed("trivago", csv);
  const missingType = result.issues.find((i) => i.code === "MISSING_ACCOMMODATION_TYPE");
  assert.ok(missingType);
  assert.match(missingType.helpUrl || "", /^https:\/\/metasearch\.com\.tr\/en\/tools\//);
  assert.ok(result.issues.some((i) => i.code === "MISSING_CATEGORY"));
});

test("meta_catalog runs in published-contract (2027) mode", () => {
  assert.equal(platformResources.meta_catalog.mode, "published-contract");
  const incomplete = "hotel_id,name\nM-1,Aegean Resort";
  const res = validateFeed("meta_catalog", incomplete);
  assert.ok(res.issues.some((i) => i.code === "MISSING_LINK"));
  assert.ok(res.issues.some((i) => i.code === "MISSING_NEIGHBORHOOD"));
  assert.ok(res.issues.some((i) => i.code === "MISSING_IMAGE"));
  assert.ok(res.issues.some((i) => i.code === "META_2027_MIGRATION"));
});

test("criteo validates readiness and flags invalid URLs", () => {
  assert.equal(platformResources.criteo.mode, "readiness");
  const json = JSON.stringify([
    { id: "C1", title: "City Hotel", link: "not-a-url", image_link: "https://example.com/a.jpg" },
  ]);
  const res = validateFeed("criteo", json);
  assert.equal(res.format, "JSON");
  assert.ok(res.issues.some((i) => i.code === "INVALID_URL"));
  assert.ok(res.issues.some((i) => i.code === "READINESS_ONLY"));
});

test("parses XML <listing> for Google Hotel Center and NDJSON for hotel_master_data", () => {
  const xml = `<?xml version="1.0"?>
  <listings>
    <listing>
      <id>G1</id>
      <name>Bosphorus Palace</name>
      <address>
        <component name="addr1">Ciragan 1</component>
        <component name="city">Istanbul</component>
        <component name="province">Istanbul</component>
        <component name="postal_code">34349</component>
      </address>
      <country>TR</country>
      <phone>+902125550000</phone>
      <latitude>41.04</latitude>
      <longitude>29.01</longitude>
    </listing>
  </listings>`;
  const gRes = validateFeed("google_hotel_center", xml);
  assert.equal(gRes.format, "XML");
  assert.equal(gRes.records, 1);
  assert.equal(gRes.issues.filter((i) => i.level === "error").length, 0);

  const ndjson = [
    JSON.stringify({ id: "N1", name: "Hotel A", country: "TR", city: "Izmir" }),
    JSON.stringify({ id: "N2", name: "Hotel B", country: "TR", city: "Antalya" }),
  ].join("\n");
  assert.equal(detectFeedFormat(ndjson), "NDJSON");
  const nRes = validateFeed("hotel_master_data", ndjson);
  assert.equal(nRes.records, 2);
});

test("Google Hotel Center enforces structured address completeness and uppercase ISO-2 country (#80, #91)", () => {
  const incompleteStructuredCsv =
    "id,name,addr1,city,country,phone\nG1,Incomplete Hotel,Main St 1,Istanbul,tr,+902125550101";
  const resCsv = validateFeed("google_hotel_center", incompleteStructuredCsv);
  assert.ok(resCsv.issues.some((i) => i.code === "MISSING_ADDRESS"));
  assert.ok(resCsv.issues.some((i) => i.code === "INVALID_COUNTRY"));

  const incompleteStructuredXml = `<?xml version="1.0"?>
  <listings><listing>
    <id>G2</id><name>Incomplete XML</name>
    <address><component name="addr1">Ciragan 1</component><component name="city">Istanbul</component></address>
    <country>TR</country><phone>+902125550101</phone>
  </listing></listings>`;
  const resXml = validateFeed("google_hotel_center", incompleteStructuredXml);
  assert.ok(resXml.issues.some((i) => i.code === "MISSING_ADDRESS"));

  const completeStructuredCsv =
    "id,name,addr1,city,province,postal_code,country,phone\nG3,Complete Hotel,Main St 1,Istanbul,Istanbul,34349,TR,+902125550101";
  const resOk = validateFeed("google_hotel_center", completeStructuredCsv);
  assert.equal(resOk.score, 100);
  assert.equal(resOk.issues.filter((i) => i.level === "error").length, 0);
});

test("Meta catalog does not treat guest `rating` as `star_rating` (#88, #91)", () => {
  const csv = [
    "hotel_id,name,description,address.addr1,address.city,address.region,address.postal_code,address.country,neighborhood[0],latitude,longitude,url,image[0].url,rating,star_rating",
    "M1,Aegean Hotel,Seafront hotel,Coast 1,Izmir,Izmir,35220,TR,Alsancak,38.43,27.14,https://example.com,https://example.com/1.jpg,8.7,4.5",
    "M2,Guest Rating Only,Seafront hotel,Coast 2,Izmir,Izmir,35220,TR,Alsancak,38.44,27.15,https://example.com/2,https://example.com/2.jpg,9.1,",
  ].join("\n");
  const res = validateFeed("meta_catalog", csv);
  assert.equal(res.issues.some((i) => i.code === "INVALID_STAR_RATING"), false);

  const badStarCsv =
    "hotel_id,name,description,address.addr1,address.city,address.region,address.postal_code,address.country,neighborhood[0],latitude,longitude,url,image[0].url,star_rating\nM3,Bad Star,Desc,Coast 3,Izmir,Izmir,35220,TR,Alsancak,38.44,27.15,https://example.com,https://example.com/3.jpg,4.3";
  const badRes = validateFeed("meta_catalog", badStarCsv);
  assert.ok(badRes.issues.some((i) => i.code === "INVALID_STAR_RATING"));
});

test("Wego flags missing required fields and invalid coordinates (#91)", () => {
  const csv = "id,name,address,city,country,latitude,longitude\nW1,Bad Geo,Main St,,TR,95.5,28.9";
  const res = validateFeed("wego", csv);
  assert.ok(res.issues.some((i) => i.code === "MISSING_CITY"));
  assert.ok(res.issues.some((i) => i.code === "INVALID_COORDINATES"));
});

test("XML parser stays linear on large unclosed-tag adversarial inputs (#79, #91)", () => {
  const adversarial = "<hotel><id>1</id><name>Unclosed".repeat(5_000);
  const start = performance.now();
  assert.throws(() => validateFeed("wego", adversarial, "xml"), /No feed records found/);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 250, `Expected linear-time parse (<250ms), got ${Math.round(elapsedMs)}ms`);

  const adversarialClosedTail = `${"<hotel><name>Unclosed".repeat(5_000)}<id>1</id></hotel>`;
  const start2 = performance.now();
  const res = validateFeed("wego", adversarialClosedTail, "xml");
  const elapsed2 = performance.now() - start2;
  assert.equal(res.records, 1);
  assert.ok(elapsed2 < 250, `Expected linear-time parse (<250ms), got ${Math.round(elapsed2)}ms`);
});

test("normalizes common hotel aliases, diffs feeds, maps targets and emits SARIF 2.1.0", () => {
  const csv1 =
    "hotel_id,hotel_name,street_address,city_name,country_code,lat,lng\n42,Demo Hotel,Main St,Istanbul,TR,41,29";
  const csv2 =
    "hotel_id,hotel_name,street_address,city_name,country_code,lat,lng\n42,Demo Grand Hotel,Main St,Istanbul,TR,41,29\n43,New Hotel,Side St,Izmir,TR,38,27";
  const normalized = normalizeHotelRecords(csv1);
  assert.equal(normalized.records[0]?.id, "42");
  assert.equal(normalized.records[0]?.name, "Demo Hotel");
  assert.equal(normalized.records[0]?.country, "TR");

  const diff = diffFeeds(csv1, csv2, "auto", "google_hotel_center");
  assert.deepEqual(diff.addedIds, ["43"]);
  assert.deepEqual(diff.changedRecords, [{ id: "42", changedFields: ["name"] }]);
  assert.ok(diff.targetComparison);

  const mapped = mapFeedToTarget("meta_catalog", csv1);
  assert.equal(mapped.records[0]?.hotel_id, "42");
  assert.ok(mapped.unpopulatedTargetFields.includes("url"));

  const validation = validateFeed("meta_catalog", csv1);
  const sarif = formatFeedValidationSarif(validation, "hotels.csv") as {
    version: string;
    runs: Array<{ results: unknown[] }>;
  };
  assert.equal(sarif.version, "2.1.0");
  assert.ok(sarif.runs[0] && sarif.runs[0].results.length > 0);
});

test("supports semicolon-delimited CSV with warning, stricter Google/Wego rules, and clean examples/hotels.csv (#5, #6, #15)", async () => {
  const { readFile } = await import("node:fs/promises");
  const exCsv = await readFile(new URL("../../examples/hotels.csv", import.meta.url), "utf8");
  for (const target of [
    "google_hotel_center",
    "wego",
    "trivago",
    "meta_catalog",
    "criteo",
    "hotel_master_data",
  ] as const) {
    const res = validateFeed(target, exCsv);
    assert.equal(res.score, 100, `Expected examples/hotels.csv to score 100 on ${target}`);
    assert.equal(res.issues.filter((i) => i.level === "error").length, 0);
  }

  const semiCsv =
    "id;name;address;city;country;latitude;longitude;phone\nH1;Grand Hotel;Ataturk 1;Antalya;TR;36.89;30.71;+902421234567";
  const semiRes = validateFeed("google_hotel_center", semiCsv);
  assert.equal(semiRes.records, 1);
  assert.ok(semiRes.issues.some((i) => i.code === "SEMICOLON_DELIMITER_DETECTED"));
  assert.equal(semiRes.issues.filter((i) => i.level === "error").length, 0);

  const badGoogle =
    "id,name,address,city,country,phone,url,star_rating,price\n1,Hotel A,Street 1,Istanbul,TR,abc,notaurl,9,xx";
  const gRes = validateFeed("google_hotel_center", badGoogle);
  assert.ok(gRes.issues.some((i) => i.code === "INVALID_PHONE"));
  assert.ok(gRes.issues.some((i) => i.code === "INVALID_URL"));
  assert.ok(gRes.issues.some((i) => i.code === "INVALID_STAR_RATING"));
  assert.ok(gRes.issues.some((i) => i.code === "INVALID_PRICE_FORMAT"));

  const badWego =
    "id,name,address,city,country,latitude,longitude\n1,Hotel A,Street 1,Istanbul,TURKEY,41.0,29.0";
  const wRes = validateFeed("wego", badWego);
  assert.ok(wRes.issues.some((i) => i.code === "INVALID_COUNTRY"));
});

test("enforces XML/JSON/CSV safety guards, malformed XML errors, duplicate headers, column mismatch, US state scoring, and neighborhood/accommodation mapping (#73, #74, #76, #90)", () => {
  // #73: DOCTYPE / ENTITY rejected
  assert.throws(
    () => validateFeed("google_hotel_center", '<!DOCTYPE listings [<!ENTITY x "a">]><listings><listing><id>1</id></listing></listings>', "xml"),
    /unsafe_xml/,
  );

  // #73: excessive JSON nesting depth rejected
  let nested = '{"id":"1"}';
  for (let i = 0; i < 70; i += 1) nested = `{"a":${nested}}`;
  assert.throws(() => validateFeed("hotel_master_data", nested, "json"), /too_deep/);

  // #73: excessive CSV columns rejected
  const wideHeader = Array.from({ length: 505 }, (_, i) => `col_${i}`).join(",");
  assert.throws(() => validateFeed("hotel_master_data", `${wideHeader}\n1`), /too_many_columns|maximum/i);

  // #74: malformed XML throws explicit error instead of silently returning partial records
  assert.throws(
    () =>
      validateFeed(
        "google_hotel_center",
        "<listings><listing><id>1</id></listing><!-- unclosed comment",
        "xml",
      ),
    /Malformed XML|unterminated|unclosed/i,
  );
  assert.throws(
    () =>
      validateFeed(
        "google_hotel_center",
        "<listings><listing><id>1</id></listing><listing><id>2</id><name><![CDATA[unclosed",
        "xml",
      ),
    /Malformed XML|unterminated|unclosed/i,
  );

  // #76: duplicate headers and CSV column count mismatch
  const dupColCsv =
    "id,name,name,address,city,country,latitude,longitude\n1,Hotel A,Hotel B,Main 1,Izmir,TR,38.4,27.1,EXTRA_CELL";
  const dupRes = validateFeed("wego", dupColCsv);
  assert.ok(dupRes.issues.some((i) => i.code === "DUPLICATE_HEADER"));
  assert.ok(dupRes.issues.some((i) => i.code === "CSV_COLUMN_MISMATCH"));

  // #90: US trivago missing state/province cannot score 100
  const usNoState =
    "partner_reference,name,street,postcode,city,country,latitude,longitude,accommodation_type,category\n" +
    "US1,Bay Hotel,100 Market St,94105,San Francisco,US,37.79,-122.39,hotel,4";
  const usRes = validateFeed("trivago", usNoState);
  assert.ok(usRes.issues.some((i) => i.code === "MISSING_STATE_US"));
  assert.ok(usRes.score < 100, `Expected US missing state to lower score below 100, got ${usRes.score}`);

  // #90: neighborhood and accommodation_type preserved through normalization, mapping and diff
  const fullCsv =
    "hotel_id,name,address,city,region,postal_code,country,neighborhood[0],accommodation_type,latitude,longitude,url,image[0].url\n" +
    "H1,Aegean Suites,Coast 1,Izmir,Izmir,35220,TR,Alsancak,hotel,38.43,27.14,https://example.com,https://example.com/1.jpg";
  const norm = normalizeHotelRecords(fullCsv, "csv", "meta_catalog");
  assert.equal(norm.records[0]?.neighborhood, "Alsancak");
  const mappedMeta = mapFeedToTarget("meta_catalog", fullCsv);
  assert.equal(mappedMeta.records[0]?.["neighborhood[0]"], "Alsancak");
  const mappedTrivago = mapFeedToTarget("trivago", fullCsv);
  assert.equal(mappedTrivago.records[0]?.accommodation_type, "hotel");

  const movedCsv = fullCsv.replace("Alsancak", "Konak");
  const diff = diffFeeds(fullCsv, movedCsv);
  assert.deepEqual(diff.changedRecords, [{ id: "H1", changedFields: ["neighborhood"] }]);
});
