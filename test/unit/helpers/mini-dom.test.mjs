import assert from "node:assert/strict";
import test from "node:test";
import { parseMiniHtml } from "./mini-dom.js";

test("mini DOM serialization escapes text and quoted attributes for reparsing", () => {
  const doc = parseMiniHtml('<p>literal &lt;tag&gt; &amp; text</p><a title="say &quot;hello&quot; &amp; go">link</a>');
  const html = doc.body.innerHTML;

  assert.equal(html, '<p>literal &lt;tag&gt; &amp; text</p><a title="say &quot;hello&quot; &amp; go">link</a>');
  const reparsed = parseMiniHtml(html);
  assert.equal(reparsed.querySelector("p").textContent, "literal <tag> & text");
  assert.equal(reparsed.querySelector("a").getAttribute("title"), 'say "hello" & go');
});
