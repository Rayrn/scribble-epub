/**
 * Remove executable markup before parsing pages fetched from Scribble Hub.
 *
 * DOMParser returns an inert document, but Chromium may still inspect markup
 * during parsing and report blocked inline handlers/speculation rules against
 * the extension page's CSP. Neither scripts nor event attributes are needed
 * by the page parsers or EPUB cleaner.
 */
export function sanitizeHtmlForParsing(input) {
  const html = String(input ?? "");
  const lowerHtml = html.toLowerCase();
  const output = [];
  let cursor = 0;

  while (cursor < html.length) {
    const open = html.indexOf("<", cursor);
    if (open === -1) {
      output.push(html.slice(cursor));
      break;
    }
    output.push(html.slice(cursor, open));

    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd === -1) {
        output.push(html.slice(open));
        break;
      }
      output.push(html.slice(open, commentEnd + 3));
      cursor = commentEnd + 3;
      continue;
    }

    const scriptStart = html.slice(open, open + 16).match(/^<script(?:\s|>)/i);
    if (scriptStart) {
      const closingScript = lowerHtml.indexOf("</script", open + scriptStart[0].length);
      if (closingScript === -1) {
        break;
      }
      const closingEnd = html.indexOf(">", closingScript + 8);
      cursor = closingEnd === -1 ? html.length : closingEnd + 1;
      continue;
    }

    let quote = "";
    let end = open + 1;
    for (; end < html.length; end += 1) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === "\"" || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
    }
    if (end === html.length) {
      output.push(html.slice(open));
      break;
    }

    let tag = html.slice(open, end + 1);
    if (/^<\s*\/?\s*[a-z][\w:-]*(?:\s|\/?>)/i.test(tag)) {
      tag = tag.replace(/\s+on[a-z][\w:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "");
    }
    output.push(tag);
    cursor = end + 1;
  }

  return output.join("");
}

export function parseSafeHtml(input) {
  return new DOMParser().parseFromString(sanitizeHtmlForParsing(input), "text/html");
}
