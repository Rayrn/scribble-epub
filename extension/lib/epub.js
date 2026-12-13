/**
 * EPUB 3 (+ EPUB 2 NCX compatible) builder and title-aware volume chunker.
 * Outputs clean chapter-level TOC metadata so ElevenReader recognises every chapter title.
 */

import { cleanChapterToXhtml, escapeXml } from "./cleaner.js";
import { extractChapterNumberFromTitle } from "./scribblehub.js";
import { ZipArchive } from "./zip.js";

const MAX_BOUNDARY_WINDOW = 10;

const DEFAULT_STYLESHEET = `body {
  font-family: Georgia, "Times New Roman", serif;
  line-height: 1.6;
  margin: 1.2em;
}
h1 {
  font-size: 1.45em;
  line-height: 1.3;
  margin: 0 0 1em 0;
}
h2, h3 {
  line-height: 1.3;
  margin: 1.2em 0 0.6em 0;
}
p {
  margin: 0 0 0.85em 0;
}
hr {
  border: none;
  border-top: 1px solid #94a3b8;
  margin: 1.5em auto;
  width: 40%;
}
blockquote.stat-block {
  border-left: 3px solid #6366f1;
  margin: 1em 0;
  padding: 0.4em 0.9em;
}
blockquote.stat-block p {
  margin: 0.25em 0;
}
blockquote.author-note,
blockquote.spoiler-block {
  border-left: 3px solid #94a3b8;
  margin: 1em 0;
  padding: 0.4em 0.9em;
}
.cover-wrap {
  text-align: center;
  margin: 0;
  padding: 0;
}
.cover-wrap img {
  max-width: 100%;
  max-height: 95vh;
}
`;

export function sanitizeFilename(raw) {
  return (raw || "Book")
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 140) || "Book";
}

function padChapterNum(num, width = 4) {
  return String(Math.max(0, Math.floor(num))).padStart(width, "0");
}

function boundaryWindow(chunkSize) {
  return Math.min(MAX_BOUNDARY_WINDOW, Math.floor(Math.max(1, chunkSize) / 2));
}

export function getVolumeBoundaryWindow(chunkSize = 100) {
  const safeChunk = Math.max(1, Math.floor(Number(chunkSize) || 100));
  return boundaryWindow(safeChunk);
}

function getTitleBoundary(chapters, cutIndex) {
  const nextTitle = String(chapters[cutIndex]?.title || "").trim();
  if (/^interlude\b/i.test(nextTitle)) return { type: "interlude", title: nextTitle };
  if (extractChapterNumberFromTitle(nextTitle) !== 1) return null;

  for (let index = cutIndex - 1; index >= Math.max(0, cutIndex - 5); index -= 1) {
    const previousNumber = extractChapterNumberFromTitle(chapters[index]?.title);
    if (previousNumber == null) continue;
    return previousNumber > 1 ? { type: "book", title: nextTitle } : null;
  }
  return null;
}

function findSuggestedCut(chapters, target, window, startOffset = 0) {
  const minCut = Math.max(1, target - window);
  const maxCut = Math.min(chapters.length - 1, target + window);
  // A reset to Chapter One starts a new book. Check the whole current volume
  // before falling back to the narrow size window so its opening chapter is
  // never put at the end of the preceding EPUB.
  for (let cut = Math.max(1, startOffset + 1); cut <= maxCut; cut += 1) {
    const boundary = getTitleBoundary(chapters, cut);
    if (boundary?.type === "book") return { cut, ...boundary };
  }

  const candidates = [];
  for (let cut = minCut; cut <= maxCut; cut += 1) {
    if (cut <= startOffset) continue;
    const boundary = getTitleBoundary(chapters, cut);
    if (boundary) candidates.push({ cut, ...boundary });
  }
  candidates.sort((a, b) =>
    Math.abs(a.cut - target) - Math.abs(b.cut - target) ||
    (a.type === b.type ? 0 : a.type === "book" ? -1 : 1) ||
    a.cut - b.cut
  );
  return candidates[0] || null;
}

/** Suggest split positions after scanning titles, falling back to the requested size. */
export function discoverVolumeBoundarySuggestions(chapters, { chunkSize = 100 } = {}) {
  const safeChunk = Math.max(1, Math.floor(Number(chunkSize) || 100));
  const window = boundaryWindow(safeChunk);
  const suggestions = [];
  let offset = 0;
  while (offset + safeChunk < chapters.length) {
    const target = offset + safeChunk;
    const preferred = findSuggestedCut(chapters, target, window, offset);
    const cut = preferred?.cut ?? target;
    suggestions.push({
      afterIndex: cut,
      type: preferred?.type || "size",
      title: preferred?.title || chapters[cut]?.title || "",
    });
    offset = cut;
  }
  return suggestions;
}

/**
 * Split an ordered (oldest -> newest) list into volumes near N chapters, preferring title markers.
 * Explicit break positions are one-based chapter counts within the supplied list.
 */
export function chunkChaptersIntoVolumes(
  chapters,
  {
    chunkSize = 100,
    startNumber = 1,
    seriesTitle = "Series",
    manualBreaks = [],
  } = {}
) {
  const safeChunk = Math.max(1, Math.floor(Number(chunkSize) || 100));
  const baseStart = Math.max(1, Math.floor(Number(startNumber) || 1));
  const totalSpanEnd = baseStart + chapters.length - 1;
  const padWidth = Math.max(4, String(totalSpanEnd).length);
  const cleanSeries = sanitizeFilename(seriesTitle);

  const windows = boundaryWindow(safeChunk);
  const requestedBreaks = [...new Set(manualBreaks.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const volumes = [];
  let offset = 0;
  while (offset < chapters.length) {
    const target = offset + safeChunk;
    const manualCut = requestedBreaks.find((cut) => cut > offset && cut <= offset + safeChunk + windows);
    const hasFullVolumeRemaining = chapters.length - offset > safeChunk;
    const suggestedCut = hasFullVolumeRemaining
      ? findSuggestedCut(chapters, target, windows, offset)?.cut
      : null;
    const cut = Math.min(chapters.length, manualCut ?? suggestedCut ?? target);
    const slice = chapters.slice(offset, cut);
    const rangeStart = baseStart + offset;
    const rangeEnd = rangeStart + slice.length - 1;
    const volumeIndex = volumes.length + 1;

    const rangeLabel =
      rangeStart === rangeEnd
        ? `Ch ${padChapterNum(rangeStart, padWidth)}`
        : `Ch ${padChapterNum(rangeStart, padWidth)}-${padChapterNum(rangeEnd, padWidth)}`;

    const humanRange =
      rangeStart === rangeEnd
        ? `Ch. ${rangeStart}`
        : `Ch. ${rangeStart}–${rangeEnd}`;

    volumes.push({
      volumeIndex,
      rangeStart,
      rangeEnd,
      chapters: slice,
      bookTitle: `${seriesTitle} (${humanRange})`,
      filename: `${cleanSeries} - ${rangeLabel}.epub`,
    });
    offset = cut;
  }

  return volumes;
}

function imageExtensionForMime(mime) {
  switch ((mime || "").toLowerCase()) {
    case "image/png":
      return { ext: "png", mediaType: "image/png" };
    case "image/gif":
      return { ext: "gif", mediaType: "image/gif" };
    case "image/webp":
      return { ext: "webp", mediaType: "image/webp" };
    default:
      return { ext: "jpg", mediaType: "image/jpeg" };
  }
}

/**
 * Build a complete, valid EPUB 3 (+ NCX) archive as a Uint8Array.
 */
export async function buildEpubBytes({
  title,
  seriesTitle = null,
  volumeIndex = null,
  author = "Unknown Author",
  description = "",
  genres = [],
  language = "en",
  identifier = null,
  cover = null,
  chapters = [],
  cleanerOptions = {},
  parseHtml = null,
  modifiedDate = new Date(),
}) {
  if (!chapters || chapters.length === 0) {
    throw new Error("Cannot build an EPUB with zero chapters.");
  }
  const includedChapters = chapters.filter((chapter) => !chapter.omitFromEpub);
  if (includedChapters.length === 0) {
    throw new Error("Cannot build an EPUB with zero included chapters.");
  }

  const zip = new ZipArchive();
  // 1. OCF rule: `mimetype` MUST be the very first entry and uncompressed.
  zip.add("mimetype", "application/epub+zip", { store: true });

  // 2. Container descriptor
  zip.add(
    "META-INF/container.xml",
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
      "  <rootfiles>",
      '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />',
      "  </rootfiles>",
      "</container>",
    ].join("\n")
  );

  // 3. Shared stylesheet
  zip.add("OEBPS/styles.css", DEFAULT_STYLESHEET);

  const safeLang = escapeXml(language || "en");
  const safeBookTitle = escapeXml(title || seriesTitle || "Untitled");
  const safeAuthor = escapeXml(author || "Unknown Author");
  const bookUid = escapeXml(
    identifier ||
      `urn:scribble-to-epub:${encodeURIComponent(seriesTitle || title || "book")}:v${volumeIndex || 1}`
  );
  const modifiedIso = modifiedDate.toISOString().replace(/\.\d{3}Z$/, "Z");

  const manifestItems = [
    { id: "css", href: "styles.css", mediaType: "text/css" },
    { id: "ncx", href: "toc.ncx", mediaType: "application/x-dtbncx+xml" },
    { id: "nav", href: "nav.xhtml", mediaType: "application/xhtml+xml", properties: "nav" },
  ];
  const spineItemRefs = [];

  // 4. Optional cover image + cover page
  if (cover?.bytes?.byteLength > 0) {
    const { ext, mediaType } = imageExtensionForMime(cover.contentType);
    const coverImgHref = `images/cover.${ext}`;
    zip.add(`OEBPS/${coverImgHref}`, cover.bytes);
    manifestItems.push({
      id: "cover-image",
      href: coverImgHref,
      mediaType,
      properties: "cover-image",
    });

    const coverXhtml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      "<!DOCTYPE html>",
      `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${safeLang}" lang="${safeLang}">`,
      "<head>",
      '  <meta charset="utf-8" />',
      `  <title>Cover</title>`,
      '  <link rel="stylesheet" type="text/css" href="styles.css" />',
      "</head>",
      "<body>",
      '  <div class="cover-wrap">',
      `    <img src="${coverImgHref}" alt="${safeBookTitle}" />`,
      "  </div>",
      "</body>",
      "</html>",
    ].join("\n");

    zip.add("OEBPS/cover.xhtml", coverXhtml);
    manifestItems.push({
      id: "cover-page",
      href: "cover.xhtml",
      mediaType: "application/xhtml+xml",
    });
    spineItemRefs.push("cover-page");
  }

  // 5. Chapter XHTML files (in reading order: oldest -> newest)
  const chapterNavEntries = [];
  includedChapters.forEach((ch, idx) => {
    const seq = String(idx + 1).padStart(4, "0");
    const itemId = `ch-${seq}`;
    const relHref = `chapters/ch-${seq}.xhtml`;
    const chapterTitle = (ch.title || `Chapter ${idx + 1}`).trim();

    const xhtml = cleanChapterToXhtml({
      rawContentHtml: ch.rawContentHtml || "",
      chapterTitle,
      lang: language,
      options: cleanerOptions,
      parseHtml,
    });

    zip.add(`OEBPS/${relHref}`, xhtml);
    manifestItems.push({
      id: itemId,
      href: relHref,
      mediaType: "application/xhtml+xml",
    });
    spineItemRefs.push(itemId);
    chapterNavEntries.push({
      id: itemId,
      href: relHref,
      title: chapterTitle,
      playOrder: idx + 1,
    });
  });

  // 6. EPUB 3 Navigation Document (`nav.xhtml`)
  const navXhtml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!DOCTYPE html>",
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${safeLang}" lang="${safeLang}">`,
    "<head>",
    '  <meta charset="utf-8" />',
    "  <title>Table of Contents</title>",
    '  <link rel="stylesheet" type="text/css" href="styles.css" />',
    "</head>",
    "<body>",
    '  <nav epub:type="toc" id="toc">',
    `    <h1>${safeBookTitle}</h1>`,
    "    <ol>",
    ...chapterNavEntries.map(
      (entry) => `      <li><a href="${escapeXml(entry.href)}">${escapeXml(entry.title)}</a></li>`
    ),
    "    </ol>",
    "  </nav>",
    "</body>",
    "</html>",
  ].join("\n");
  zip.add("OEBPS/nav.xhtml", navXhtml);

  // 7. EPUB 2 NCX Table of Contents (`toc.ncx`) for maximum reader compatibility
  const ncxXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">',
    "  <head>",
    `    <meta name="dtb:uid" content="${bookUid}" />`,
    '    <meta name="dtb:depth" content="1" />',
    '    <meta name="dtb:totalPageCount" content="0" />',
    '    <meta name="dtb:maxPageNumber" content="0" />',
    "  </head>",
    "  <docTitle>",
    `    <text>${safeBookTitle}</text>`,
    "  </docTitle>",
    "  <navMap>",
    ...chapterNavEntries.map((entry) =>
      [
        `    <navPoint id="nav-${entry.id}" playOrder="${entry.playOrder}">`,
        `      <navLabel><text>${escapeXml(entry.title)}</text></navLabel>`,
        `      <content src="${escapeXml(entry.href)}" />`,
        "    </navPoint>",
      ].join("\n")
    ),
    "  </navMap>",
    "</ncx>",
  ].join("\n");
  zip.add("OEBPS/toc.ncx", ncxXml);

  // 8. Package Document (`content.opf`)
  const metadataLines = [
    `    <dc:identifier id="book-id">${bookUid}</dc:identifier>`,
    `    <dc:title>${safeBookTitle}</dc:title>`,
    `    <dc:creator>${safeAuthor}</dc:creator>`,
    `    <dc:language>${safeLang}</dc:language>`,
    `    <meta property="dcterms:modified">${modifiedIso}</meta>`,
  ];
  if (description) {
    metadataLines.push(`    <dc:description>${escapeXml(description)}</dc:description>`);
  }
  for (const genre of genres || []) {
    if (genre) {
      metadataLines.push(`    <dc:subject>${escapeXml(genre)}</dc:subject>`);
    }
  }
  if (seriesTitle) {
    metadataLines.push(
      `    <meta property="belongs-to-collection" id="series-id">${escapeXml(seriesTitle)}</meta>`,
      '    <meta refines="#series-id" property="collection-type">series</meta>'
    );
    if (volumeIndex != null) {
      metadataLines.push(
        `    <meta refines="#series-id" property="group-position">${Number(volumeIndex)}</meta>`
      );
    }
  }
  if (cover?.bytes?.byteLength > 0) {
    metadataLines.push('    <meta name="cover" content="cover-image" />');
  }

  const opfXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">',
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    ...metadataLines,
    "  </metadata>",
    "  <manifest>",
    ...manifestItems.map((item) => {
      const props = item.properties ? ` properties="${escapeXml(item.properties)}"` : "";
      return `    <item id="${escapeXml(item.id)}" href="${escapeXml(item.href)}" media-type="${escapeXml(item.mediaType)}"${props} />`;
    }),
    "  </manifest>",
    '  <spine toc="ncx">',
    ...spineItemRefs.map((idref) => `    <itemref idref="${escapeXml(idref)}" />`),
    "  </spine>",
    "</package>",
  ].join("\n");
  zip.add("OEBPS/content.opf", opfXml);

  return zip.toUint8Array(modifiedDate);
}
