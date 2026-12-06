import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanChapterToXhtml,
  isDecorativeDividerText,
} from "../extension/lib/cleaner.js";
import { buildEpubBytes, chunkChaptersIntoVolumes } from "../extension/lib/epub.js";
import { compareVersions } from "../extension/lib/updater.js";
import { ZipArchive, unzipEntries } from "../extension/lib/zip.js";
import {
  ScribbleFetcher,
  classifyScribbleUrl,
  extractChapterNumberFromTitle,
  normalizeTocOldestFirst,
  parseSeriesDocument,
} from "../extension/lib/scribblehub.js";

/**
 * Minimal HTML -> DOM-like parser for Node unit tests (zero npm dependencies).
 * Supports element/text nodes, class/attr queries, remove/replaceWith, and cloning
 * for our cleaner's exact DOM operations.
 */
class MiniNode {
  constructor(nodeType, tagName = "", attrs = {}, text = "") {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.nodeValue = text;
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = null;
  }

  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get textContent() {
    if (this.nodeType === 3) return this.nodeValue;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(val) {
    this.childNodes = [];
    if (val !== "" && val != null) {
      const t = new MiniNode(3, "", {}, String(val));
      t.ownerDocument = this.ownerDocument;
      this.appendChild(t);
    }
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  setAttribute(name, val) {
    this.attrs[name] = String(val);
  }

  get classList() {
    const classes = new Set((this.attrs.class || "").split(/\s+/).filter(Boolean));
    return {
      contains: (c) => classes.has(c),
    };
  }

  appendChild(child) {
    if (child.parentNode) {
      const idx = child.parentNode.childNodes.indexOf(child);
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  replaceWith(...nodes) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const idx = parent.childNodes.indexOf(this);
    if (idx < 0) return;
    for (const n of nodes) {
      if (n.parentNode) n.remove();
      n.parentNode = parent;
    }
    parent.childNodes.splice(idx, 1, ...nodes);
    this.parentNode = null;
  }

  matchesSingle(sel) {
    if (this.nodeType !== 1) return false;
    let s = sel.trim();
    const attrContainMatch = s.match(/\[([a-zA-Z0-9_-]+)\*=['"]?([^'"\]]+)['"]?\]/);
    if (attrContainMatch) {
      const [, attrName, needle] = attrContainMatch;
      if (!(this.attrs[attrName] || "").includes(needle)) return false;
      s = s.replace(attrContainMatch[0], "");
    }
    if (!s) return true;
    if (s.startsWith("#")) return this.attrs.id === s.slice(1);
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    const [tagPart, classPart] = s.split(".");
    if (tagPart && this.tagName.toLowerCase() !== tagPart.toLowerCase()) return false;
    if (classPart && !this.classList.contains(classPart)) return false;
    return true;
  }

  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  matches(selectorGroup) {
    if (this.nodeType !== 1) return false;
    const selectors = selectorGroup.split(",").map((s) => s.trim()).filter(Boolean);
    return selectors.some((sel) => {
      if (sel.includes(">")) {
        const [parentSel, childSel] = sel.split(">").map((p) => p.trim());
        return (
          this.matchesSingle(childSel) &&
          this.parentNode &&
          this.parentNode.matchesSingle(parentSel)
        );
      }
      if (sel.includes(" ")) {
        const [ancSel, selfSel] = sel.split(/\s+/);
        if (!this.matchesSingle(selfSel)) return false;
        let cur = this.parentNode;
        while (cur) {
          if (cur.matchesSingle?.(ancSel)) return true;
          cur = cur.parentNode;
        }
        return false;
      }
      return this.matchesSingle(sel);
    });
  }

  querySelectorAll(selectorGroup) {
    const out = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (child.matches(selectorGroup)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selectorGroup) {
    return this.querySelectorAll(selectorGroup)[0] || null;
  }
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/gi, "\u00A0")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

function parseMiniHtml(html) {
  const doc = {
    createElement(tag) {
      const n = new MiniNode(1, tag);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode(text) {
      const n = new MiniNode(3, "", {}, text);
      n.ownerDocument = doc;
      return n;
    },
    body: null,
    querySelector(sel) {
      return this.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return this.body.querySelectorAll(sel);
    },
  };

  const root = doc.createElement("body");
  doc.body = root;
  const stack = [root];
  const voidSet = new Set(["br", "hr", "img", "meta", "input", "link"]);
  const tokenRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z0-9]+)((?:\s+[^\s/>=]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/g;

  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0].startsWith("<!--")) continue;
    if (m[3] !== undefined) {
      const text = decodeHtmlEntities(m[3]);
      stack[stack.length - 1].appendChild(doc.createTextNode(text));
      continue;
    }
    const isClosing = m[0].startsWith("</");
    const tag = m[1].toLowerCase();
    if (isClosing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName.toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = {};
    const attrRe = /([^\s/>=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let am;
    while ((am = attrRe.exec(m[2] || "")) !== null) {
      attrs[am[1]] = decodeHtmlEntities(am[2] ?? am[3] ?? am[4] ?? "");
    }
    const el = new MiniNode(1, tag, attrs);
    el.ownerDocument = doc;
    stack[stack.length - 1].appendChild(el);
    const selfClosing = m[0].endsWith("/>") || voidSet.has(tag);
    if (!selfClosing) {
      stack.push(el);
    }
  }

  return doc;
}

test("classifyScribbleUrl parses series and chapter URLs accurately", () => {
  const s = classifyScribbleUrl(
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/?toc=2#comment"
  );
  assert.equal(s.kind, "series");
  assert.equal(s.seriesId, "411747");
  assert.equal(s.slug, "rebirth-of-the-nephilim");
  assert.equal(
    s.canonicalUrl,
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/"
  );

  const c = classifyScribbleUrl(
    "https://www.scribblehub.com/read/411747-rebirth-of-the-nephilim/chapter/411755/"
  );
  assert.equal(c.kind, "chapter");
  assert.equal(c.seriesId, "411747");
  assert.equal(c.chapterId, "411755");
  assert.equal(
    c.inferredSeriesUrl,
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/"
  );

  assert.equal(classifyScribbleUrl("https://example.com/foo").kind, "other");
});

test("normalizeTocOldestFirst flips Scribble Hub reverse-chronological TOCs to oldest-first", () => {
  // Mirrors the exact newest-to-oldest issue from the screenshot (Ch 510 -> 509 -> 508 -> 507)
  const newestFirst = [
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90510/",
      chapterId: "90510",
      title: "Chapter 510: Meet and Greet",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90509/",
      chapterId: "90509",
      title: "Chapter 509: Falling into Rhythm",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90508/",
      chapterId: "90508",
      title: "Chapter 508: Family Forge",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90507/",
      chapterId: "90507",
      title: "Chapter 507: Philosophy and Iced Tea",
      order: null,
    },
  ];

  const sorted = normalizeTocOldestFirst(newestFirst);
  assert.deepEqual(
    sorted.map((e) => e.title),
    [
      "Chapter 507: Philosophy and Iced Tea",
      "Chapter 508: Family Forge",
      "Chapter 509: Falling into Rhythm",
      "Chapter 510: Meet and Greet",
    ]
  );
  assert.equal(sorted[0].index, 1);
  assert.equal(sorted[3].index, 4);
  assert.equal(extractChapterNumberFromTitle(sorted[0].title), 507);
});

test("ElevenReader cleaner strips author notes, silences dividers, flattens stat tables, and deduplicates title", () => {
  assert.equal(isDecorativeDividerText("***"), true);
  assert.equal(isDecorativeDividerText("* * * *"), true);
  assert.equal(isDecorativeDividerText("=========="), true);
  assert.equal(isDecorativeDividerText("Chapter 1"), false);

  const rawHtml = `
    <p>Chapter 12: Awakening</p>
    <div class="wi_authornotes">Patreon plug: read 20 chapters ahead!</div>
    <p>First spoken paragraph &amp; dialogue &nbsp; here.</p>
    <p>* * *</p>
    <table>
      <tr><th>Name</th><td>Aurelia</td></tr>
      <tr><th>Strength</th><td>24</td></tr>
    </table>
    <p>Final paragraph after stats.</p>
  `;

  const xhtml = cleanChapterToXhtml({
    rawContentHtml: rawHtml,
    chapterTitle: "Chapter 12: Awakening",
    parseHtml: parseMiniHtml,
  });

  assert.ok(!xhtml.includes("Patreon plug"), "Author note should be stripped");
  assert.ok(!xhtml.includes("* * *"), "ASCII divider should become <hr />");
  assert.ok(xhtml.includes("<hr />"), "Semantic scene break should be emitted");
  assert.ok(
    xhtml.includes("<strong>Strength:</strong> 24"),
    "LitRPG stat table should flatten into spoken key-value paragraphs"
  );
  // Title should appear in <title> and <h1>, NOT a third time as a duplicate <p>
  const occurrences = xhtml.split("Chapter 12: Awakening").length - 1;
  assert.equal(occurrences, 2);
});

test("chunkChaptersIntoVolumes and buildEpubBytes produce valid OCF/XML 100-chapter EPUBs", async () => {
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
    author: "Test Author",
    description: "A test LitRPG story.",
    genres: ["Fantasy", "LitRPG"],
    chapters: volumes[0].chapters,
    parseHtml: parseMiniHtml,
  });

  // Verify OCF magic bytes: bytes 30..38 == "mimetype" and bytes 38..58 == "application/epub+zip"
  const magicSlice = new TextDecoder().decode(epubBytes.slice(30, 58));
  assert.equal(magicSlice, "mimetypeapplication/epub+zip");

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

    assert.equal(pyCheck, "OK:106:104");
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test("unzipEntries and compareVersions handle release zip extraction and version checks", async () => {
  assert.equal(compareVersions("0.1.2", "0.1.1"), 1);
  assert.equal(compareVersions("v0.1.10", "0.1.2"), 1);
  assert.equal(compareVersions("0.1.3", "0.1.3"), 0);
  assert.equal(compareVersions("0.1.0", "0.1.1"), -1);

  const z = new ZipArchive();
  z.add("manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.1.5" }));
  z.add("lib/sample.js", "export const x = 42;\n".repeat(40));
  const zipBytes = await z.toUint8Array();

  const files = await unzipEntries(zipBytes);
  assert.equal(files.length, 2);
  const mf = JSON.parse(new TextDecoder().decode(files.find((f) => f.path === "manifest.json").bytes));
  assert.equal(mf.version, "0.1.5");
});

test("parseSeriesDocument and resolveSeriesChapterByIndex jump to true Chapter 1 instead of page 1 bottom", async () => {
  // Simulate a 32-chapter series where page 1 only lists the 15 newest chapters (32 down to 18)
  // and the logged-in button says "Reading" rather than "Read".
  const page1Links = Array.from({ length: 15 }, (_, i) => {
    const chNum = 32 - i;
    return `<li class="toc_w" order="${chNum}"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/${1000 + chNum}/">Chapter ${chNum}</a></li>`;
  }).join("");

  const seriesHtml = `
    <div class="fic_title">Rebirth of the Nephilim</div>
    <span class="auth_name_fic">Author</span>
    <span class="cnt_toc">32</span>
    <div class="read_buttons">
      <a href="https://www.scribblehub.com/read/411747-rebirth/chapter/1025/">Reading</a>
    </div>
    <ol class="toc_ol">${page1Links}</ol>
  `;

  const page1Doc = parseMiniHtml(seriesHtml);
  const parsed = parseSeriesDocument(page1Doc, "https://www.scribblehub.com/series/411747/rebirth/");

  // Must NOT mistake Chapter 18 (bottom of page 1) or "Reading" bookmark for firstChapterUrl!
  assert.equal(parsed.firstChapterUrl, null);
  assert.equal(
    parsed.continueChapterUrl,
    "https://www.scribblehub.com/read/411747-rebirth/chapter/1025/"
  );

  // Stub fetchDocument on ScribbleFetcher to verify it jumps directly to ?toc=3 (single request!) for Chapter 1
  const requestedUrls = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requestedUrls.push(url);
    assert.equal(url, "https://www.scribblehub.com/series/411747/rebirth/?toc=3");
    return parseMiniHtml(`
      <ol class="toc_ol">
        <li class="toc_w" order="2"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/1002/">Chapter 2</a></li>
        <li class="toc_w" order="1"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/1001/">Chapter 1: Beginning</a></li>
      </ol>
    `);
  };

  const ch1 = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: "https://www.scribblehub.com/series/411747/rebirth/",
    totalChapters: 32,
    targetIndex: 1,
    initialDoc: page1Doc,
  });

  assert.equal(requestedUrls.length, 1);
  assert.equal(ch1.url, "https://www.scribblehub.com/read/411747-rebirth/chapter/1001/");
  assert.equal(ch1.title, "Chapter 1: Beginning");
});
