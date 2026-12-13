import assert from "node:assert/strict";
import test from "node:test";
import { cleanChapterToXhtml, isDecorativeDividerText } from "../../../extension/lib/cleaner.js";
import { parseMiniHtml } from "../helpers/mini-dom.js";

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

test("cleaner preserves optional notes and flattens mixed stat rows and spoiler blocks", () => {
  const xhtml = cleanChapterToXhtml({
    rawContentHtml: `
      <div class="wi_authornotes">Author note</div>
      <p>   &nbsp; </p>
      <h1>Nested heading</h1>
      <table>
        <tr><td>Single cell</td></tr>
        <tr><td>Attribute:</td><td>Value</td></tr>
        <tr><td>One</td><td>Two</td><td>Three</td></tr>
        <tr><td> </td></tr>
      </table>
      <div class="sp-wrap"><div class="sp-head">Secret</div><div class="sp-body"><div class="spdiv">toggle</div><p>Hidden truth</p></div></div>
      <custom-tag>safe child</custom-tag>
    `,
    chapterTitle: "Current Chapter",
    parseHtml: parseMiniHtml,
    options: { removeAuthorNotes: false },
  });

  assert.match(xhtml, /class="author-note"/);
  assert.match(xhtml, /<h2>Nested heading<\/h2>/);
  assert.match(xhtml, /<strong>Single cell<\/strong>/);
  assert.match(xhtml, /<strong>Attribute:<\/strong> Value/);
  assert.match(xhtml, /One — Two — Three/);
  assert.match(xhtml, /class="spoiler-block"/);
  assert.match(xhtml, /<strong>Secret<\/strong>/);
  assert.match(xhtml, /Hidden truth/);
  assert.match(xhtml, /safe child/);
  assert.doesNotMatch(xhtml, /toggle|<p>\s*<\/p>/);
});

test("cleaner preserves each multi-cell status row as one separate paragraph", () => {
  const xhtml = cleanChapterToXhtml({
    rawContentHtml: `
      <table>
        <tr><td>Race:</td><td>Nephilim</td></tr>
        <tr><td>Primary Class:</td><td>Mirror Knight (20)</td></tr>
        <tr><td>Secondary Class:</td><td>None</td></tr>
      </table>
    `,
    chapterTitle: "Status",
    parseHtml: parseMiniHtml,
  });

  assert.match(xhtml, /<p><strong>Race:<\/strong> Nephilim<\/p><p><strong>Primary Class:<\/strong> Mirror Knight \(20\)<\/p><p><strong>Secondary Class:<\/strong> None<\/p>/);
});

test("cleaner emits a placeholder when sanitising leaves no body content", () => {
  const xhtml = cleanChapterToXhtml({
    rawContentHtml: "<script>unsafe()</script><p> &nbsp; </p><button>discard</button>",
    chapterTitle: "Empty",
    parseHtml: parseMiniHtml,
  });
  assert.match(xhtml, /<p>\[Empty chapter\]<\/p>/);
});

