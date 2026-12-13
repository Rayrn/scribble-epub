/**
 * ElevenReader / TTS-optimised HTML cleaner and strict XHTML 1.1 / EPUB 3 serializer.
 */

import { parseSafeHtml } from "./safe-html.js";

export const DEFAULT_CLEANER_OPTIONS = {
  removeAuthorNotes: true,
  cleanDividersForTts: true,
  flattenTablesForTts: true,
  dedupeTitleHeading: true,
  unwrapSpoilers: true,
};

const ALLOWED_TAGS = new Set([
  "p", "div", "span", "em", "i", "strong", "b", "u", "s", "sub", "sup", "blockquote",
  "ul", "ol", "li", "br", "hr", "h2", "h3", "h4", "pre", "code", "details", "summary",
  "table", "thead", "tbody", "tr", "th", "td",
]);

// Elements whose content is never readable chapter text.
const DROPPED_TAGS = new Set(["script", "style", "iframe", "noscript", "svg", "canvas", "button", "input"]);

const VOID_TAGS = new Set(["br", "hr"]);

// Matches decorative scene-break lines like "***", "* * *", "=====", "-----", "~~~~~", "♦ ♦ ♦"
const DIVIDER_LINE_RE =
  /^[\s*=_~\-—–•·♦♢❖✦✧★☆◈▣▪▫+|/\\<>]{3,}$/u;

export function escapeXml(str) {
  if (!str) return "";
  return String(str)
    // Strip illegal XML 1.0 control characters (keep \t, \n, \r)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeComparableTitle(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[\s\u00A0]+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .trim();
}

export function isDecorativeDividerText(text) {
  const trimmed = (text || "").replace(/\u00A0/g, " ").trim();
  if (!trimmed) return false;
  // Must contain zero letters or digits and at least 3 visible punctuation/symbol characters
  if (/[\p{L}\p{N}]/u.test(trimmed)) return false;
  const nonSpace = trimmed.replace(/\s+/g, "");
  return nonSpace.length >= 3 && DIVIDER_LINE_RE.test(trimmed);
}

/**
 * Convert LitRPG / status HTML tables into clean paragraph blocks so TTS engines
 * pause naturally between rows instead of running table cells together.
 */
function flattenTableElement(table, doc) {
  const wrapper = doc.createElement("blockquote");
  wrapper.setAttribute("class", "stat-block");

  const rows = [...table.querySelectorAll("tr")];
  for (const row of rows) {
    const cells = [...row.querySelectorAll("th, td")]
      .map((cell) => (cell.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);

    if (cells.length === 0) continue;

    const p = doc.createElement("p");
    if (cells.length === 1) {
      const strong = doc.createElement("strong");
      strong.textContent = cells[0];
      p.appendChild(strong);
    } else if (cells.length === 2) {
      const strong = doc.createElement("strong");
      strong.textContent = cells[0].endsWith(":") ? cells[0] : `${cells[0]}:`;
      p.appendChild(strong);
      p.appendChild(doc.createTextNode(` ${cells[1]}`));
    } else {
      p.textContent = cells.join(" — ");
    }
    // Keep one paragraph per source row so EPUB readers and TTS pause between rows.
    wrapper.appendChild(p);
  }

  return wrapper;
}

/**
 * Serialize a cleaned DOM subtree into guaranteed well-formed XHTML markup.
 */
function serializeNodeToXhtml(node) {
  // Node.TEXT_NODE === 3
  if (node.nodeType === 3) {
    return escapeXml(node.nodeValue || "");
  }
  // Node.ELEMENT_NODE === 1
  if (node.nodeType !== 1) {
    return "";
  }

  let tag = node.tagName.toLowerCase();
  if (tag === "h1") {
    // Chapter title itself is rendered as the single top-level <h1>; demote inner h1s to h2.
    tag = "h2";
  }

  if (DROPPED_TAGS.has(tag)) return "";

  if (!ALLOWED_TAGS.has(tag)) {
    // Unwrap unknown elements while preserving their text/children
    return [...node.childNodes].map(serializeNodeToXhtml).join("");
  }

  if (VOID_TAGS.has(tag)) {
    return `<${tag} />`;
  }

  const classAttr = node.getAttribute("class");
  const safeClass =
    classAttr && /^(stat-block|author-note|spoiler-block)$/.test(classAttr)
      ? ` class="${escapeXml(classAttr)}"`
      : "";

  const inner = [...node.childNodes].map(serializeNodeToXhtml).join("");
  return `<${tag}${safeClass}>${inner}</${tag}>`;
}

/**
 * Clean raw Scribble Hub chapter HTML and return a complete, valid XHTML 1.1 / EPUB 3 document string.
 */
export function cleanChapterToXhtml({
  rawContentHtml,
  chapterTitle,
  lang = "en",
  options = {},
  parseHtml = null,
}) {
  const cfg = { ...DEFAULT_CLEANER_OPTIONS, ...options };
  const doc = (parseHtml || parseSafeHtml)(`<div id="sh-root">${rawContentHtml || ""}</div>`);
  const root = doc.querySelector("#sh-root") || doc.body;

  // Always remove avatars, scripts, and stray navigation controls
  root
    .querySelectorAll("script, style, iframe, .p-avatar-wrap, .modern-footnotes-footnote a")
    .forEach((el) => el.remove());

  // Author notes & announcements
  for (const el of [...root.querySelectorAll(".wi_authornotes, .wi_news")]) {
    if (cfg.removeAuthorNotes) el.remove();
    else el.setAttribute("class", "author-note");
  }

  // Spoilers (.sp-wrap on Scribble Hub)
  if (cfg.unwrapSpoilers) {
    for (const wrap of [...root.querySelectorAll(".sp-wrap")]) {
      wrap.querySelector(".sp-body > .spdiv")?.remove();
      const block = doc.createElement("blockquote");
      block.setAttribute("class", "spoiler-block");
      const headText = wrap.querySelector(".sp-head")?.textContent?.trim();
      if (headText) {
        const labelP = doc.createElement("p");
        const strong = doc.createElement("strong");
        strong.textContent = headText;
        labelP.appendChild(strong);
        block.appendChild(labelP);
      }
      const body = wrap.querySelector(".sp-body");
      if (body) {
        while (body.firstChild) {
          block.appendChild(body.firstChild);
        }
      }
      wrap.replaceWith(block);
    }
  }

  // LitRPG status tables -> spoken lines
  if (cfg.flattenTablesForTts) {
    for (const table of [...root.querySelectorAll("table")]) {
      table.replaceWith(flattenTableElement(table, doc));
    }
  }

  // Replace ASCII/symbol divider paragraphs ("***", "===", "---") with semantic <hr />
  if (cfg.cleanDividersForTts) {
    for (const el of [...root.querySelectorAll("p, div")]) {
      if (el.children.length === 0 && isDecorativeDividerText(el.textContent)) {
        el.replaceWith(doc.createElement("hr"));
      }
    }
  }

  // Deduplicate leading heading/paragraph if it repeats chapterTitle verbatim
  if (cfg.dedupeTitleHeading && chapterTitle) {
    const targetNorm = normalizeComparableTitle(chapterTitle);
    const firstMeaningful = [...root.children].find(
      (el) => (el.textContent || "").trim().length > 0 || el.tagName.toLowerCase() === "hr"
    );
    if (
      firstMeaningful &&
      /^(p|h1|h2|h3|h4|div)$/i.test(firstMeaningful.tagName) &&
      firstMeaningful.children.length <= 2 &&
      normalizeComparableTitle(firstMeaningful.textContent) === targetNorm
    ) {
      firstMeaningful.remove();
    }
  }

  // Drop empty paragraphs that only held whitespace / nbsp (collapse excessive gaps)
  for (const p of [...root.querySelectorAll("p")]) {
    const hasBreakOrRule = p.querySelector("br, hr");
    if (!hasBreakOrRule && (p.textContent || "").replace(/[\s\u00A0]+/g, "") === "") {
      p.remove();
    }
  }

  let bodyXhtml = [...root.childNodes].map(serializeNodeToXhtml).join("\n").trim();
  if (!bodyXhtml) {
    bodyXhtml = "<p>[Empty chapter]</p>";
  }

  const title = chapterTitle || "Chapter";
  return xhtmlDocument({
    lang,
    title,
    stylesheetHref: "../styles.css",
    epubNamespace: true,
    bodyLines: [
      '  <section epub:type="chapter" role="doc-chapter">',
      `    <h1>${escapeXml(title)}</h1>`,
      `    ${bodyXhtml}`,
      "  </section>",
    ],
  });
}

/** Wrap pre-escaped body lines in a complete XHTML document for an EPUB package. */
export function xhtmlDocument({ lang, title, stylesheetHref, bodyLines, epubNamespace = false }) {
  const safeLang = escapeXml(lang || "en");
  const epubXmlns = epubNamespace ? ' xmlns:epub="http://www.idpf.org/2007/ops"' : "";
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!DOCTYPE html>",
    `<html xmlns="http://www.w3.org/1999/xhtml"${epubXmlns} xml:lang="${safeLang}" lang="${safeLang}">`,
    "<head>",
    '  <meta charset="utf-8" />',
    `  <title>${escapeXml(title)}</title>`,
    `  <link rel="stylesheet" type="text/css" href="${stylesheetHref}" />`,
    "</head>",
    "<body>",
    ...bodyLines,
    "</body>",
    "</html>",
  ].join("\n");
}
