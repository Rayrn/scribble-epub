import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeHtmlForParsing } from "../../../extension/lib/safe-html.js";

test("sanitizer removes scripts and inline event handlers without changing safe markup", () => {
  const source = '<p onclick="run()" class="story">Keep me <a onmouseover=run() href="/chapter">here</a></p><script>alert(1)</script><!-- onclick="comment" -->';
  assert.equal(
    sanitizeHtmlForParsing(source),
    '<p class="story">Keep me <a href="/chapter">here</a></p><!-- onclick="comment" -->',
  );
});

test("sanitizer handles quoted greater-than signs and unterminated scripts safely", () => {
  assert.equal(
    sanitizeHtmlForParsing('<div data-value=">" onload="run()">text</div>'),
    '<div data-value=">">text</div>',
  );
  assert.equal(sanitizeHtmlForParsing("before<script>never execute"), "before");
});
