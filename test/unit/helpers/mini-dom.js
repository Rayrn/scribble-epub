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

  get innerHTML() {
    return this.childNodes.map(serializeMiniNode).join("");
  }

  cloneNode(deep = false) {
    const clone = new MiniNode(this.nodeType, this.tagName, this.attrs, this.nodeValue || "");
    clone.ownerDocument = this.ownerDocument;
    if (deep) {
      for (const child of this.childNodes) clone.appendChild(child.cloneNode(true));
    }
    return clone;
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

function serializeMiniNode(node) {
  if (node.nodeType === 3) return escapeHtmlText(node.nodeValue);
  const tag = node.tagName.toLowerCase();
  const attrs = Object.entries(node.attrs)
    .map(([name, value]) => ` ${name}="${escapeHtmlAttribute(value)}"`)
    .join("");
  const open = `<${tag}${attrs}>`;
  if (["br", "hr", "img", "meta", "input", "link"].includes(tag)) return open;
  return `${open}${node.childNodes.map(serializeMiniNode).join("")}</${tag}>`;
}

function escapeHtmlText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttribute(value) {
  return escapeHtmlText(value).replace(/"/g, "&quot;");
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

export function parseMiniHtml(html) {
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
