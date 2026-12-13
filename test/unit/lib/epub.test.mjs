import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildEpubBytes,
  chunkChaptersIntoVolumes,
  discoverVolumeBoundarySuggestions,
  getVolumeBoundaryWindow,
  sanitizeFilename,
} from "../../../extension/lib/epub.js";
import { ZipArchive, unzipEntries } from "../../../extension/lib/zip.js";
import { parseMiniHtml } from "../helpers/mini-dom.js";

test(
  "chunkChaptersIntoVolumes and buildEpubBytes produce valid OCF/XML 100-chapter EPUBs",
  { timeout: 500 },
  async () => {
  const chapters = Array.from({ length: 235 }, (_, i) => {
    const num = 201 + i;
    return {
      title: `Chapter ${num}: Step ${i + 1}`,
      rawContentHtml: `<p>Story content for chapter ${num} with &amp; entities.</p><p>===</p><p>Second scene.</p>`,
    };
  });

  const volumes = chunkChaptersIntoVolumes(chapters, {
    chunkSize: 100,
    startNumber: 201,
    seriesTitle: "Rebirth of the Nephilim",
  });

  assert.equal(volumes.length, 3);
  assert.equal(volumes[0].filename, "Rebirth of the Nephilim - Ch 0201-0300.epub");
  assert.equal(volumes[1].filename, "Rebirth of the Nephilim - Ch 0301-0400.epub");
  assert.equal(volumes[2].filename, "Rebirth of the Nephilim - Ch 0401-0435.epub");
  assert.equal(volumes[0].chapters.length, 100);
  assert.equal(volumes[1].chapters.length, 100);
  assert.equal(volumes[2].chapters.length, 35);

  const epubBytes = await buildEpubBytes({
    title: volumes[0].bookTitle,
    seriesTitle: "Rebirth of the Nephilim",
    volumeIndex: volumes[0].volumeIndex,
    author: "Test & Author",
    description: "A <test> LitRPG story.",
    genres: ["Fantasy & Magic", "LitRPG"],
    cover: { bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" },
    chapters: volumes[0].chapters,
    parseHtml: parseMiniHtml,
  });

  // Verify OCF magic bytes: bytes 30..38 == "mimetype" and bytes 38..58 == "application/epub+zip"
  const magicSlice = new TextDecoder().decode(epubBytes.slice(30, 58));
  assert.equal(magicSlice, "mimetypeapplication/epub+zip");

  const epubEntries = await unzipEntries(epubBytes);
  const epubText = (entryPath) => {
    const entry = epubEntries.find(({ path: entryName }) => entryName === entryPath);
    assert.ok(entry, `Missing EPUB entry: ${entryPath}`);
    return new TextDecoder().decode(entry.bytes);
  };
  const packageDocument = epubText("OEBPS/content.opf");
  const navigationDocument = epubText("OEBPS/nav.xhtml");
  const legacyNavigation = epubText("OEBPS/toc.ncx");
  assert.match(packageDocument, /<dc:creator>Test &amp; Author<\/dc:creator>/);
  assert.match(packageDocument, /<dc:description>A &lt;test&gt; LitRPG story\.<\/dc:description>/);
  assert.match(packageDocument, /<dc:subject>Fantasy &amp; Magic<\/dc:subject>/);
  assert.match(packageDocument, /properties="cover-image"/);
  assert.match(epubText("OEBPS/cover.xhtml"), /<img src="images\/cover\.png"/);
  assert.match(navigationDocument, /Chapter 201: Step 1/);
  assert.match(navigationDocument, /Chapter 300: Step 100/);
  assert.equal((legacyNavigation.match(/<navPoint /g) || []).length, 100);

  // Validate ZIP integrity and parse every single XML/XHTML document inside via Python's strict XML parser!
  const tmpFile = path.join(os.tmpdir(), `scribble-epub-test-${Date.now()}.epub`);
  fs.writeFileSync(tmpFile, epubBytes);
  try {
    const pyCheck = execFileSync(
      "python3",
      [
        "-c",
        `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None, "CRC check failed"
    infos = zf.infolist()
    assert infos[0].filename == "mimetype", f"First entry was {infos[0].filename}"
    assert infos[0].compress_type == zipfile.ZIP_STORED, "mimetype must be stored uncompressed"
    assert zf.read("mimetype") == b"application/epub+zip"
    xml_count = 0
    for info in infos:
        if info.filename.endswith((".xml", ".opf", ".ncx", ".xhtml")):
            ET.fromstring(zf.read(info.filename))
            xml_count += 1
    print(f"OK:{len(infos)}:{xml_count}")
`,
        tmpFile,
      ],
      { encoding: "utf8" }
    ).trim();

    assert.equal(pyCheck, "OK:108:105");
  } finally {
    fs.unlinkSync(tmpFile);
  }
  },
);

test("ZIP extraction rejects checksum corruption and path traversal", async () => {
  const ordinary = new ZipArchive();
  ordinary.add("chapter.txt", "x");
  const corrupt = await ordinary.toUint8Array();
  corrupt[30 + new TextEncoder().encode("chapter.txt").length] ^= 0xff;
  await assert.rejects(unzipEntries(corrupt), /CRC32 checksum mismatch/);

  const unsafe = new ZipArchive();
  unsafe.add("../outside.txt", "x");
  await assert.rejects(unzipEntries(await unsafe.toUint8Array()), /Unsafe path in ZIP archive/);
});

test("volume names are sanitised and empty EPUB builds are rejected", async () => {
  assert.equal(sanitizeFilename('  Bad<>Name...?  '), "Bad Name");
  assert.equal(sanitizeFilename(""), "Book");
  assert.deepEqual(chunkChaptersIntoVolumes([]), []);
  await assert.rejects(buildEpubBytes({ title: "Empty", chapters: [] }), /zero chapters/);
});

test("volume suggestions prefer nearby interludes and chapter-number resets", () => {
  const chapters = Array.from({ length: 225 }, (_, index) => ({ title: `Chapter ${index + 1}: Story` }));
  chapters[97] = { title: "Interlude – Royalty" };
  chapters[199] = { title: "Chapter One – New Book" };

  assert.equal(getVolumeBoundaryWindow(100), 10);
  assert.deepEqual(discoverVolumeBoundarySuggestions(chapters, { chunkSize: 100 }).map(({ afterIndex, type }) => ({ afterIndex, type })), [
    { afterIndex: 97, type: "interlude" },
    { afterIndex: 199, type: "book" },
  ]);
});

test("automatic splits keep a new book start out of the preceding EPUB", () => {
  const chapters = Array.from({ length: 125 }, (_, index) => ({ title: `Chapter ${index + 1}: Story` }));
  chapters[78] = { title: "Chapter Seventy-Nine: Previous Book Finale" };
  chapters[79] = { title: "Chapter One – New Book" };

  const suggestions = discoverVolumeBoundarySuggestions(chapters, { chunkSize: 100 });
  const volumes = chunkChaptersIntoVolumes(chapters, { chunkSize: 100 });

  assert.deepEqual(suggestions.map(({ afterIndex, type }) => ({ afterIndex, type })), [
    { afterIndex: 79, type: "book" },
  ]);
  assert.deepEqual(volumes.map(({ chapters: volume }) => volume.length), [79, 46]);
  assert.equal(volumes[1].chapters[0].title, "Chapter One – New Book");
});

test("manual volume breaks override automatic splits and retain every chapter", () => {
  const chapters = Array.from({ length: 24 }, (_, index) => ({ title: `Chapter ${index + 1}: Story` }));
  const volumes = chunkChaptersIntoVolumes(chapters, { chunkSize: 10, manualBreaks: [6, 15] });

  assert.deepEqual(volumes.map(({ chapters: volume }) => volume.length), [6, 9, 9]);
  assert.deepEqual(volumes.flatMap(({ chapters: volume }) => volume), chapters);
});

test("edited splits may be any distance apart and positions past the list are ignored", () => {
  const chapters = Array.from({ length: 60 }, (_, index) => ({ title: `Chapter ${index + 1}: Story` }));

  const farApart = chunkChaptersIntoVolumes(chapters, { chunkSize: 10, manualBreaks: [35] });
  assert.deepEqual(farApart.map(({ chapters: volume }) => volume.length), [35, 10, 10, 5]);

  const pastEnd = chunkChaptersIntoVolumes(chapters.slice(0, 25), { chunkSize: 10, manualBreaks: [40] });
  assert.deepEqual(pastEnd.map(({ chapters: volume }) => volume.length), [10, 10, 5]);
});

test("automatic boundaries do not split a final remainder shorter than the target", () => {
  const chapters = Array.from({ length: 95 }, (_, index) => ({ title: `Chapter ${index + 1}: Story` }));
  chapters[90] = { title: "Interlude – Late Story" };

  const volumes = chunkChaptersIntoVolumes(chapters, { chunkSize: 100 });

  assert.deepEqual(volumes.map(({ chapters: volume }) => volume.length), [95]);
});

const automaticBoundaryLayouts = [
  { name: "plain titles", count: 250, chunkSize: 100, titles: {}, expectedCuts: [100, 200] },
  { name: "an interlude near the target", count: 250, chunkSize: 100, titles: { 97: "Interlude – Royalty" }, expectedCuts: [97, 197] },
  { name: "a book reset inside the volume", count: 250, chunkSize: 100, titles: { 60: "Chapter One – New Book" }, expectedCuts: [60, 160] },
  { name: "a book reset near the end", count: 230, chunkSize: 100, titles: { 199: "Chapter One – New Book" }, expectedCuts: [100, 199] },
  { name: "an interlude in a short remainder", count: 95, chunkSize: 100, titles: { 90: "Interlude – Late Story" }, expectedCuts: [] },
  { name: "exactly one volume", count: 100, chunkSize: 100, titles: {}, expectedCuts: [] },
  { name: "one chapter over a volume", count: 101, chunkSize: 100, titles: {}, expectedCuts: [100] },
  { name: "a chunk of one", count: 5, chunkSize: 1, titles: {}, expectedCuts: [1, 2, 3, 4] },
  { name: "an unusable chunk size", count: 7, chunkSize: 0, titles: {}, expectedCuts: [] },
];

for (const { name, count, chunkSize, titles, expectedCuts } of automaticBoundaryLayouts) {
  test(`automatic cuts with ${name} are fixed and shared by suggestions and chunking`, () => {
    const chapters = Array.from({ length: count }, (_, index) => ({ title: titles[index] || `Chapter ${index + 1}: Story` }));

    const suggested = discoverVolumeBoundarySuggestions(chapters, { chunkSize }).map(({ afterIndex }) => afterIndex);
    const sizes = chunkChaptersIntoVolumes(chapters, { chunkSize }).map(({ chapters: volume }) => volume.length);
    const cuts = sizes.slice(0, -1).map((size, index) => sizes.slice(0, index + 1).reduce((sum, n) => sum + n, 0));

    // Suggestions and chunking share their cut logic, so agreeing is not enough: pin the cuts too.
    assert.deepEqual(suggested, expectedCuts);
    assert.deepEqual(cuts, expectedCuts);
    assert.equal(sizes.reduce((sum, n) => sum + n, 0), count);
  });
}

test("EPUB output omits selected chapters from its spine and navigation", async () => {
  const bytes = await buildEpubBytes({
    title: "Example",
    chapters: [
      { title: "Chapter 1", rawContentHtml: "<p>Keep this</p>" },
      { title: "Announcement!", rawContentHtml: "<p>Skip this</p>", omitFromEpub: true },
    ],
    parseHtml: parseMiniHtml,
  });
  const entries = await unzipEntries(bytes);
  const paths = entries.map(({ path }) => path);
  const navigation = new TextDecoder().decode(entries.find(({ path }) => path === "OEBPS/nav.xhtml").bytes);

  assert.ok(paths.includes("OEBPS/chapters/ch-0001.xhtml"));
  assert.equal(paths.includes("OEBPS/chapters/ch-0002.xhtml"), false);
  assert.match(navigation, /Chapter 1/);
  assert.doesNotMatch(navigation, /Announcement!/);
});

test("single-chapter volume labels use a singular range", () => {
  const [volume] = chunkChaptersIntoVolumes([{ title: "Interlude" }], {
    chunkSize: 1,
    startNumber: 7,
    seriesTitle: "Example",
  });

  assert.equal(volume.filename, "Example - Ch 0007.epub");
  assert.equal(volume.bookTitle, "Example (Ch. 7)");
  assert.equal(volume.rangeStart, volume.rangeEnd);
});

test("EPUB optional metadata defaults cleanly and cover MIME types map to supported formats", async () => {
  const chapter = { rawContentHtml: "<p>Only chapter.</p>" };
  const bareBytes = await buildEpubBytes({ chapters: [chapter], parseHtml: parseMiniHtml });
  const bareEntries = await unzipEntries(bareBytes);
  const bareOpf = new TextDecoder().decode(bareEntries.find(({ path }) => path === "OEBPS/content.opf").bytes);
  const bareNav = new TextDecoder().decode(bareEntries.find(({ path }) => path === "OEBPS/nav.xhtml").bytes);
  assert.match(bareOpf, /<dc:title>Untitled<\/dc:title>/);
  assert.match(bareOpf, /<dc:creator>Unknown Author<\/dc:creator>/);
  assert.match(bareOpf, /<dc:language>en<\/dc:language>/);
  assert.doesNotMatch(bareOpf, /dc:description|dc:subject|cover-image|belongs-to-collection/);
  assert.match(bareNav, /Chapter 1/);
  assert.doesNotMatch(bareEntries.map(({ path }) => path).join("\n"), /cover\.xhtml|images\//);

  for (const [contentType, extension, mediaType] of [
    ["image/gif", "gif", "image/gif"],
    ["image/webp", "webp", "image/webp"],
    ["image/avif", "jpg", "image/jpeg"],
  ]) {
    const bytes = await buildEpubBytes({
      title: "Covered",
      cover: { bytes: new Uint8Array([1]), contentType },
      chapters: [chapter],
      parseHtml: parseMiniHtml,
    });
    const entries = await unzipEntries(bytes);
    const imagePath = `OEBPS/images/cover.${extension}`;
    assert.ok(entries.some(({ path }) => path === imagePath), `${contentType} should map to ${extension}`);
    const opf = new TextDecoder().decode(entries.find(({ path }) => path === "OEBPS/content.opf").bytes);
    assert.match(opf, new RegExp(`href="images/cover\\.${extension}" media-type="${mediaType}"`));
  }
});
