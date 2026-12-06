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

