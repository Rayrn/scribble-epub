/**
 * Scribble Hub URL classification, DOM extraction, and polite network fetcher.
 */

import { parseSafeHtml } from "./safe-html.js";

export const DEFAULT_DELAY_MS = 7500;

export class ChallengeBlockedError extends Error {
  constructor(message, url, status = 403) {
    super(message);
    this.name = "ChallengeBlockedError";
    this.url = url;
    this.status = status;
  }
}

/**
 * Classify a URL as a Scribble Hub series page, chapter page, or unsupported URL.
 */
export function classifyScribbleUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { kind: "other", rawUrl: "" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { kind: "other", rawUrl };
  }

  if (!/^(?:www\.)?scribblehub\.com$/i.test(parsed.hostname)) {
    return { kind: "other", rawUrl };
  }

  const seriesMatch = parsed.pathname.match(/^\/series\/(\d+)\/([^/?#]+)\/?/i);
  if (seriesMatch) {
    const [, seriesId, slug] = seriesMatch;
    return {
      kind: "series",
      seriesId,
      slug,
      canonicalUrl: `https://www.scribblehub.com/series/${seriesId}/${slug}/`,
    };
  }

  const chapterMatch = parsed.pathname.match(
    /^\/read\/(\d+)(?:-([^/?#]+))?\/chapter\/(\d+)\/?/i
  );
  if (chapterMatch) {
    const [, seriesId, slug = "", chapterId] = chapterMatch;
    const seriesPart = slug ? `${seriesId}-${slug}` : seriesId;
    return {
      kind: "chapter",
      seriesId,
      slug,
      chapterId,
      canonicalUrl: `https://www.scribblehub.com/read/${seriesPart}/chapter/${chapterId}/`,
      inferredSeriesUrl: slug
        ? `https://www.scribblehub.com/series/${seriesId}/${slug}/`
        : null,
    };
  }

  return { kind: "other", rawUrl };
}

/**
 * Extract a numeric chapter number from a chapter title if present (e.g. "Chapter 510: Meet" -> 510).
 */
export function extractChapterNumberFromTitle(title) {
  if (!title) return null;
  const chMatch = title.match(/\b(?:chapter|ch\.?)\s*(\d+(?:\.\d+)?)\b/i);
  if (chMatch) return Number(chMatch[1]);
  const wordMatch = title.match(/\b(?:chapter|ch\.?)\s+([a-z]+(?:[- ][a-z]+)*)(?=\s*(?:[:–—-]|$))/i);
  if (wordMatch) {
    const parsed = parseEnglishChapterNumber(wordMatch[1]);
    if (parsed != null) return parsed;
  }
  const leadingMatch = title.trim().match(/^#?(\d+)(?:\s*[-:.)]|\s+)/);
  if (leadingMatch) return Number(leadingMatch[1]);
  return null;
}

function parseEnglishChapterNumber(raw) {
  const units = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
    seventeen: 17, eighteen: 18, nineteen: 19,
  };
  const tens = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const words = raw.toLowerCase().replace(/-/g, " ").split(/\s+/).filter((word) => word !== "and");
  const parseUnderThousand = (parts) => {
    if (parts.length === 1 && Object.hasOwn(units, parts[0])) return units[parts[0]];
    if (parts.length === 1 && Object.hasOwn(tens, parts[0])) return tens[parts[0]];
    if (parts.length === 2 && Object.hasOwn(tens, parts[0]) &&
        Object.hasOwn(units, parts[1]) && units[parts[1]] > 0 && units[parts[1]] < 10) {
      return tens[parts[0]] + units[parts[1]];
    }
    if (parts.length >= 2 && parts[1] === "hundred" &&
        Object.hasOwn(units, parts[0]) && units[parts[0]] > 0 && units[parts[0]] < 10) {
      if (parts.length === 2) return units[parts[0]] * 100;
      if (parts.length === 3 && Object.hasOwn(units, parts[2])) {
        return units[parts[0]] * 100 + units[parts[2]];
      }
      if (parts.length === 3 && Object.hasOwn(tens, parts[2])) {
        return units[parts[0]] * 100 + tens[parts[2]];
      }
      if (parts.length === 4 && Object.hasOwn(tens, parts[2]) &&
          Object.hasOwn(units, parts[3]) && units[parts[3]] > 0 && units[parts[3]] < 10) {
        return units[parts[0]] * 100 + tens[parts[2]] + units[parts[3]];
      }
    }
    return null;
  };

  const thousandIndex = words.indexOf("thousand");
  if (thousandIndex >= 0) {
    if (words.indexOf("thousand", thousandIndex + 1) >= 0) return null;
    const thousands = parseUnderThousand(words.slice(0, thousandIndex));
    const remainderWords = words.slice(thousandIndex + 1);
    const remainder = remainderWords.length ? parseUnderThousand(remainderWords) : 0;
    return thousands != null && thousands > 0 && remainder != null
      ? thousands * 1000 + remainder
      : null;
  }
  return parseUnderThousand(words);
}

/**
 * Check whether an HTTP response or parsed HTML page is gated by a security challenge.
 * Never attempt to bypass challenges; surface cleanly so the user can view in their tab.
 */
export function detectSecurityChallenge(doc, status = 200) {
  if (status === 403 || status === 429 || status === 503) {
    return true;
  }
  if (!doc) return false;
  const hasStoryMarker = Boolean(
    doc.querySelector(
      "#chp_raw, div.fic_row, div.fic_title, ol.toc_ol, a.toc_a, div.chapter-title"
    )
  );
  if (hasStoryMarker) return false;

  const title = (doc.querySelector("title")?.textContent || "").trim().toLowerCase();
  if (
    title.includes("just a moment") ||
    title.includes("attention required") ||
    title.includes("security check") ||
    title.includes("access denied")
  ) {
    return true;
  }
  return Boolean(
    doc.querySelector(
      "#challenge-running, #cf-challenge-running, form#challenge-form, #challenge-error-text"
    )
  );
}

/**
 * Extract TOC chapter links from a Series page or AJAX fragment document.
 */
export function parseTocEntriesFromDoc(doc, baseUrl = "https://www.scribblehub.com/") {
  const anchors = [...doc.querySelectorAll("a.toc_a")];
  const entries = [];
  for (const a of anchors) {
    const rawHref = a.getAttribute("href");
    if (!rawHref) continue;
    let absUrl;
    try {
      absUrl = new URL(rawHref, baseUrl).href;
    } catch {
      continue;
    }
    const info = classifyScribbleUrl(absUrl);
    if (info.kind !== "chapter") continue;

    const li = a.closest("li");
    const orderAttr = li?.getAttribute("order");
    const order = orderAttr != null && orderAttr !== "" ? Number(orderAttr) : null;

    entries.push({
      url: info.canonicalUrl,
      chapterId: info.chapterId,
      seriesId: info.seriesId,
      title: (a.textContent || "").replace(/\s+/g, " ").trim() || `Chapter ${info.chapterId}`,
      order: Number.isFinite(order) ? order : null,
    });
  }
  return entries;
}

/**
 * Deduplicate and normalize TOC entries so index 0 is ALWAYS the oldest chapter (Chapter 1)
 * and the last index is the newest chapter.
 */
export function normalizeTocOldestFirst(entries, firstChapterUrl = null) {
  const seen = new Set();
  const deduped = [];
  for (const item of entries) {
    if (!item?.url || seen.has(item.url)) continue;
    seen.add(item.url);
    deduped.push({ ...item });
  }

  if (deduped.length <= 1) {
    return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
  }

  // 1. Scribble Hub <li class="toc_w" order="N"> carries explicit 1-based chronological order.
  const allHaveOrder = deduped.every((e) => Number.isFinite(e.order));
  if (allHaveOrder) {
    const uniqueOrders = new Set(deduped.map((e) => e.order));
    if (uniqueOrders.size === deduped.length) {
      deduped.sort((a, b) => a.order - b.order);
      return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
    }
  }

  // 2. If we know the canonical First Chapter URL and it sits at the end, reverse.
  if (firstChapterUrl) {
    const canonicalFirst = classifyScribbleUrl(firstChapterUrl).canonicalUrl || firstChapterUrl;
    if (deduped[deduped.length - 1].url === canonicalFirst && deduped[0].url !== canonicalFirst) {
      deduped.reverse();
      return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
    }
    if (deduped[0].url === canonicalFirst) {
      return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
    }
  }

  // Chapter IDs are WordPress post IDs and remain chronological when book chapter numbers reset.
  const firstId = Number(deduped[0].chapterId);
  const lastId = Number(deduped[deduped.length - 1].chapterId);
  if (Number.isFinite(firstId) && Number.isFinite(lastId) && firstId !== lastId) {
    if (firstId > lastId) deduped.reverse();
    return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
  }

  // 3. Fall back to chapter numbers in titles when chronological IDs are unavailable.
  const firstNum = extractChapterNumberFromTitle(deduped[0].title);
  const lastNum = extractChapterNumberFromTitle(deduped[deduped.length - 1].title);
  if (firstNum !== null && lastNum !== null && firstNum !== lastNum) {
    if (firstNum > lastNum) {
      deduped.reverse();
    }
    return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
  }

  return deduped.map((item, idx) => ({ ...item, index: idx + 1 }));
}

/**
 * Parse metadata and visible links from a Scribble Hub Series page DOM.
 */
export function parseSeriesDocument(doc, pageUrl) {
  const urlInfo = classifyScribbleUrl(pageUrl);
  const postIdInput = doc.querySelector("#mypostid")?.getAttribute("value");
  const seriesId = urlInfo.seriesId || postIdInput || "";

  let title = doc.querySelector("div.fic_title")?.textContent?.trim() || "";
  if (!title) {
    title = (doc.querySelector("title")?.textContent || "")
      .replace(/\s*\|\s*Scribble Hub\s*$/i, "")
      .trim();
  }

  const author = doc.querySelector("span.auth_name_fic")?.textContent?.trim() || "Unknown Author";

  let coverUrl = null;
  const coverImg = doc.querySelector("div.fic_image img");
  if (coverImg?.getAttribute("src")) {
    try {
      coverUrl = new URL(coverImg.getAttribute("src"), pageUrl).href;
    } catch {
      coverUrl = null;
    }
  }

  let description = "";
  const descSource = doc.querySelector(".wi_fic_desc");
  if (descSource) {
    const clone = descSource.cloneNode(true);
    clone.querySelectorAll(".dots, .morelink").forEach((el) => el.remove());
    clone.querySelectorAll(".testhide").forEach((el) => el.replaceWith(...el.childNodes));
    description = (clone.textContent || "").replace(/\s+\n/g, "\n").trim();
  }

  const genres = [...doc.querySelectorAll(".wi_fic_genre a.fic_genre")]
    .map((el) => el.textContent.trim())
    .filter(Boolean);

  const cntText = doc.querySelector("span.cnt_toc")?.textContent?.replace(/,/g, "") || "";
  const chpCounter = doc.querySelector("#chpcounter")?.getAttribute("value") || "";
  const totalChapters =
    parseInt(cntText, 10) || parseInt(chpCounter, 10) || null;

  let firstChapterUrl = null;
  let continueChapterUrl = null;
  let continueChapterLabel = null;

  for (const btn of doc.querySelectorAll("a.read_buttons[href*='/read/'], .read_buttons a[href*='/read/']")) {
    const href = btn.getAttribute("href");
    if (!href) continue;
    const classified = classifyScribbleUrl(new URL(href, pageUrl).href);
    if (classified.kind !== "chapter") continue;
    const label = (btn.textContent || "").replace(/\s+/g, " ").trim();
    if (/continue|reading\b/i.test(label) && !/^start\s+reading$/i.test(label)) {
      continueChapterUrl = classified.canonicalUrl;
      continueChapterLabel = label;
    } else if (!firstChapterUrl) {
      firstChapterUrl = classified.canonicalUrl;
    }
  }

  const pageTocEntries = parseTocEntriesFromDoc(doc, pageUrl);
  // A partial newest-first TOC can begin with a new book's "Chapter One" and
  // can reuse page-relative order values, so infer the series start only when
  // the visible TOC is known to be complete.
  if (!firstChapterUrl && totalChapters && pageTocEntries.length >= totalChapters) {
    const normalized = normalizeTocOldestFirst(pageTocEntries, null);
    firstChapterUrl = normalized[0]?.url || null;
  }

  return {
    seriesId,
    seriesUrl:
      urlInfo.kind === "series"
        ? urlInfo.canonicalUrl
        : pageUrl,
    title: title || "Untitled Series",
    author,
    coverUrl,
    description,
    genres,
    totalChapters,
    firstChapterUrl,
    continueChapterUrl,
    continueChapterLabel,
    pageTocEntries,
  };
}

/**
 * Parse chapter content, title, series metadata, and Next/Previous links from a Chapter page DOM.
 */
export function parseChapterDocument(doc, pageUrl) {
  const urlInfo = classifyScribbleUrl(pageUrl);

  const chapterTitle =
    doc.querySelector("div.chapter-title")?.textContent?.replace(/\s+/g, " ").trim() ||
    doc.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() ||
    `Chapter ${urlInfo.chapterId || ""}`.trim();

  const seriesAnchor =
    doc.querySelector("div.chp_byauthor a[href*='/series/']") ||
    doc.querySelector("a.chp-release[href*='/series/']") ||
    doc.querySelector("a[href*='/series/']");

  let seriesUrl = urlInfo.inferredSeriesUrl || null;
  let seriesTitle = "";
  if (seriesAnchor) {
    seriesTitle = (seriesAnchor.textContent || "").replace(/\s+/g, " ").trim();
    const rawSeriesHref = seriesAnchor.getAttribute("href");
    if (rawSeriesHref) {
      try {
        const resolved = classifyScribbleUrl(new URL(rawSeriesHref, pageUrl).href);
        if (resolved.kind === "series") {
          seriesUrl = resolved.canonicalUrl;
        }
      } catch {
        // keep inferredSeriesUrl
      }
    }
  }

  const authorAnchor =
    doc.querySelector("div.chp_byauthor a[href*='/profile/']") ||
    doc.querySelector("span.auth_name_fic");
  const author = authorAnchor?.textContent?.replace(/\s+/g, " ").trim() || "";

  const contentEl = doc.querySelector("div#chp_raw") || doc.querySelector("div.fic_row");
  const rawContentHtml = contentEl ? contentEl.innerHTML : "";
  const plainText = contentEl ? contentEl.textContent || "" : "";
  const wordCount = plainText.trim() ? plainText.trim().split(/\s+/).length : 0;

  const findNavChapterUrl = (selector, fallbackTextRegex) => {
    const candidates = [...doc.querySelectorAll(selector)];
    if (fallbackTextRegex) {
      for (const a of doc.querySelectorAll(".prenext a, .nav_chp_fi a")) {
        if (fallbackTextRegex.test((a.textContent || "").trim())) {
          candidates.push(a);
        }
      }
    }
    for (const a of candidates) {
      if (a.classList.contains("disabled") || a.getAttribute("aria-disabled") === "true") {
        continue;
      }
      const rawHref = a.getAttribute("href");
      if (!rawHref || rawHref === "#" || rawHref.startsWith("javascript:")) {
        continue;
      }
      try {
        const resolved = classifyScribbleUrl(new URL(rawHref, pageUrl).href);
        if (resolved.kind === "chapter" && resolved.canonicalUrl !== urlInfo.canonicalUrl) {
          return resolved.canonicalUrl;
        }
      } catch {
        continue;
      }
    }
    return null;
  };

  const nextUrl = findNavChapterUrl("a.btn-next, a[rel='next']", /^next$/i);
  const prevUrl = findNavChapterUrl("a.btn-prev, a[rel='prev']", /^prev(?:ious)?$/i);

  return {
    seriesId: urlInfo.seriesId || classifyScribbleUrl(seriesUrl || "").seriesId || "",
    chapterId: urlInfo.chapterId || "",
    url: urlInfo.canonicalUrl || pageUrl,
    title: chapterTitle,
    seriesTitle,
    seriesUrl,
    author,
    rawContentHtml,
    wordCount,
    nextUrl,
    prevUrl,
  };
}

/**
 * Polite Chrome-extension fetcher that chains Referer + Sec-Fetch-* headers
 * scoped strictly to this extension's initiator domain.
 */
export class ScribbleFetcher {
  constructor({ delayMs = DEFAULT_DELAY_MS, onWaitTick = null } = {}) {
    this.delayMs = Math.max(1500, Number(delayMs) || DEFAULT_DELAY_MS);
    this.lastNetworkFetchAt = 0;
    this.onWaitTick = onWaitTick;
  }

  setDelayMs(delayMs) {
    this.delayMs = Math.max(1500, Number(delayMs) || DEFAULT_DELAY_MS);
  }

  async waitForPoliteSlot(signal) {
    const jitter = Math.floor(Math.random() * 550);
    const targetGap = this.delayMs + jitter;
    const elapsed = Date.now() - this.lastNetworkFetchAt;
    let remaining = targetGap - elapsed;
    if (this.lastNetworkFetchAt === 0 || remaining <= 0) {
      return;
    }

    while (remaining > 0) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      this.onWaitTick?.(remaining);
      const step = Math.min(250, remaining);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, step);
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        }
      });
      remaining = targetGap - (Date.now() - this.lastNetworkFetchAt);
    }
    this.onWaitTick?.(0);
  }

  async setNavigationHeaders(refererUrl) {
    const response = await chrome.runtime.sendMessage({
      type: "FETCHER_SET_HEADERS",
      refererUrl,
    });
    if (response?.error) throw new Error(response.error);
  }

  async clearNavigationHeaders() {
    const response = await chrome.runtime.sendMessage({ type: "FETCHER_CLEAR_HEADERS" });
    if (response?.error) throw new Error(response.error);
  }

  async syncPartitionedCookies() {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "FETCHER_SYNC_COOKIES",
      });
      if (response?.error) throw new Error(response.error);
    } catch {
      // Partitioned cookies API optional depending on Chrome flags/version.
    }
  }

  async fetchDocument(url, { referer = null, signal = null, skipRateLimit = false } = {}) {
    if (!skipRateLimit) {
      await this.waitForPoliteSlot(signal);
    }
    await this.syncPartitionedCookies();
    await this.setNavigationHeaders(referer || "https://www.scribblehub.com/");

    this.lastNetworkFetchAt = Date.now();
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal,
    });

    const html = await response.text();
    const doc = parseSafeHtml(html);

    if (detectSecurityChallenge(doc, response.status)) {
      throw new ChallengeBlockedError(
        `Scribble Hub returned a security check (${response.status}). Open Scribble Hub in your browser tab to verify your session, then click Resume.`,
        url,
        response.status
      );
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }

    return doc;
  }

  async fetchBinary(url, { referer = "https://www.scribblehub.com/", signal = null } = {}) {
    await this.setNavigationHeaders(referer);
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching asset ${url}`);
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, contentType };
  }

  /**
   * Resolve a specific 1-based chronological chapter (e.g. 1 = oldest Chapter 1, or 201 = Chapter 201)
   * directly from Scribble Hub's paginated TOC in a SINGLE page request instead of crawling all pages.
   */
  async resolveSeriesChapterByIndex({
    seriesUrl,
    totalChapters = null,
    targetIndex = 1,
    initialDoc = null,
    signal = null,
  }) {
    let page1Doc = initialDoc;
    if (!page1Doc) {
      page1Doc = await this.fetchDocument(seriesUrl, {
        referer: "https://www.scribblehub.com/",
        signal,
      });
    }

    const page1Entries = parseTocEntriesFromDoc(page1Doc, seriesUrl);
    if (page1Entries.length === 0) {
      throw new Error("Could not find any Table of Contents entries on this Series page.");
    }

    const total =
      totalChapters ||
      parseInt(page1Doc.querySelector("span.cnt_toc")?.textContent?.replace(/,/g, "") || "0", 10) ||
      page1Entries.length;

    let clampedTarget = Math.max(1, Math.min(total, Math.floor(Number(targetIndex) || 1)));

    // If all chapters fit on page 1, normalize oldest-first and index directly
    if (page1Entries.length >= total) {
      const sorted = normalizeTocOldestFirst(page1Entries, null);
      return sorted[clampedTarget - 1] || sorted[0];
    }

    // Scribble Hub can reset order values on each page. Prefer chronological chapter IDs,
    // and trust order values only when page 1's range fits the global edge of the TOC.
    let isDescending = true;
    let orderIsGlobal = false;
    let chronologicalTotal = total;
    if (page1Entries.length >= 2) {
      const first = page1Entries[0];
      const last = page1Entries[page1Entries.length - 1];
      const firstId = Number(first.chapterId);
      const lastId = Number(last.chapterId);
      const hasChapterIdDirection = Number.isFinite(firstId) && Number.isFinite(lastId) && firstId !== lastId;
      const chapterIdsDescending = hasChapterIdDirection && firstId > lastId;
      const hasOrderDirection = Number.isFinite(first.order) && Number.isFinite(last.order) && first.order !== last.order;
      const orderDescending = hasOrderDirection && first.order > last.order;
      const orderAscending = hasOrderDirection && first.order < last.order;
      const orderValues = page1Entries.map((entry) => entry.order);
      const ordersFollowDirection = hasOrderDirection && orderValues.every((order, index) =>
        index === 0 || (orderDescending ? order < orderValues[index - 1] : order > orderValues[index - 1])
      );
      const highestOrder = Math.max(first.order, last.order);
      const orderFitsGlobalDescending = orderDescending && ordersFollowDirection &&
        highestOrder > page1Entries.length && highestOrder >= total - page1Entries.length;
      const orderFitsGlobalAscending = orderAscending && ordersFollowDirection && first.order === 1 &&
        hasChapterIdDirection && !chapterIdsDescending;
      orderIsGlobal = (orderFitsGlobalDescending || orderFitsGlobalAscending) &&
        (!hasChapterIdDirection || (orderDescending === chapterIdsDescending));

      if (orderIsGlobal) {
        isDescending = orderDescending;
        if (isDescending) {
          chronologicalTotal = highestOrder;
          // A cached total can outlive chapters being removed from the live TOC.
          // Once page 1 gives us the current global edge, do not calculate a page
          // beyond that edge (which would otherwise produce ?toc=0).
          clampedTarget = Math.min(clampedTarget, chronologicalTotal);
        }
      } else if (hasChapterIdDirection) {
        isDescending = firstId > lastId;
      } else {
        const n1 = extractChapterNumberFromTitle(first.title);
        const n2 = extractChapterNumberFromTitle(last.title);
        if (n1 !== null && n2 !== null && n1 !== n2) isDescending = n1 > n2;
      }
    }

    const pageSize = page1Entries.length || 15;

    const offsetFromTop = isDescending ? chronologicalTotal - clampedTarget : clampedTarget - 1;
    const targetPage = Math.floor(offsetFromTop / pageSize) + 1;
    const indexInPage = offsetFromTop % pageSize;

    const exactPage1Order = orderIsGlobal
      ? page1Entries.find((entry) => entry.order === clampedTarget)
      : null;
    if (exactPage1Order) {
      return { ...exactPage1Order, index: clampedTarget };
    }
    const positionalPage1Entry = page1Entries[indexInPage];
    if (targetPage === 1 && positionalPage1Entry) {
      return { ...positionalPage1Entry, index: clampedTarget };
    }

    const targetTocUrl = `${seriesUrl}?toc=${targetPage}`;
    const targetDoc = await this.fetchDocument(targetTocUrl, {
      referer: seriesUrl,
      signal,
    });
    const entries = parseTocEntriesFromDoc(targetDoc, targetTocUrl);
    if (entries.length === 0) {
      throw new Error(`TOC page ${targetPage} returned no chapters.`);
    }

    const byOrder = orderIsGlobal ? entries.find((e) => e.order === clampedTarget) : null;
    if (byOrder) {
      return { ...byOrder, index: clampedTarget };
    }

    // If explicit order attributes exist but shifted by 1 page (e.g. draft count mismatch), check neighbour page
    if (Number.isFinite(entries[0]?.order)) {
      const minOrder = Math.min(...entries.map((e) => e.order));
      const maxOrder = Math.max(...entries.map((e) => e.order));
      let adjPage = null;
      if (clampedTarget < minOrder) {
        adjPage = isDescending ? targetPage + 1 : targetPage - 1;
      } else if (clampedTarget > maxOrder) {
        adjPage = isDescending ? targetPage - 1 : targetPage + 1;
      }
      if (adjPage && adjPage >= 1) {
        const adjUrl = `${seriesUrl}?toc=${adjPage}`;
        const adjDoc = await this.fetchDocument(adjUrl, {
          referer: targetTocUrl,
          signal,
        });
        const adjEntries = parseTocEntriesFromDoc(adjDoc, adjUrl);
        const exactAdj = adjEntries.find((e) => e.order === clampedTarget);
        if (exactAdj) {
          return { ...exactAdj, index: clampedTarget };
        }
      }
    }

    const picked = entries[Math.min(indexInPage, entries.length - 1)];
    if (clampedTarget === 1 && isDescending) {
      const pickedChapterNumber = extractChapterNumberFromTitle(picked?.title);
      if (pickedChapterNumber != null && pickedChapterNumber > 1) {
        throw new Error(
          `Could not verify the oldest chapter: the calculated TOC page points to ${picked.title}. Load the full chapter list and choose Chapter 1 instead.`
        );
      }
    }
    return { ...picked, index: clampedTarget };
  }

  /**
   * Load full Series TOC sorted Oldest -> Newest.
   * Tries fast same-origin WordPress TOC AJAX in the active Scribble Hub tab first,
   * and falls back cleanly to chained ?toc= pagination if needed.
   */
  async fetchSeriesTocOldestFirst({
    seriesMeta,
    initialDoc = null,
    tabId = null,
    signal = null,
    onProgress = null,
  }) {
    const baseUrl = seriesMeta.seriesUrl;
    const expectedTotal = seriesMeta.totalChapters || 0;

    // Fast path: ask the already-open Scribble Hub tab to query WordPress's TOC AJAX endpoint once.
    if (tabId && seriesMeta.seriesId && globalThis.chrome?.scripting) {
      try {
        onProgress?.({ phase: "ajax", loaded: 0, total: expectedTotal });
        const [injResult] = await chrome.scripting.executeScript({
          target: { tabId },
          func: async (postId) => {
            const body = new URLSearchParams({
              action: "wi_getreleases_pagination",
              pagenum: "-1",
              mypostid: String(postId),
            });
            const res = await fetch("https://www.scribblehub.com/wp-admin/admin-ajax.php", {
              method: "POST",
              credentials: "include",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "X-Requested-With": "XMLHttpRequest",
              },
              body: body.toString(),
            });
            if (!res.ok) return null;
            return await res.text();
          },
          args: [seriesMeta.seriesId],
        });

        if (injResult?.result) {
          const ajaxDoc = parseSafeHtml(injResult.result);
          const ajaxEntries = parseTocEntriesFromDoc(ajaxDoc, baseUrl);
          if (
            ajaxEntries.length > 0 &&
            (!expectedTotal || ajaxEntries.length >= Math.min(expectedTotal, 16))
          ) {
            if (!expectedTotal || ajaxEntries.length >= expectedTotal) {
              const sorted = normalizeTocOldestFirst(ajaxEntries, seriesMeta.firstChapterUrl);
              onProgress?.({ phase: "done", loaded: sorted.length, total: sorted.length });
              return sorted;
            }
          }
        }
      } catch {
        // Fall through cleanly to ?toc= pagination.
      }
    }

    // Fallback path: sequentially walk ?toc=1, ?toc=2, ... with chained Referer.
    let firstDoc = initialDoc;
    if (!firstDoc) {
      firstDoc = await this.fetchDocument(baseUrl, {
        referer: "https://www.scribblehub.com/",
        signal,
      });
    }

    let collected = parseTocEntriesFromDoc(firstDoc, baseUrl);
    const totalCount =
      expectedTotal ||
      parseInt(firstDoc.querySelector("span.cnt_toc")?.textContent?.replace(/,/g, "") || "0", 10) ||
      collected.length;

    onProgress?.({ phase: "paginate", loaded: collected.length, total: totalCount });

    let pageIndex = 1;
    let referer = baseUrl;
    let lastBatchCount = collected.length;

    while (collected.length < totalCount && lastBatchCount > 0) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      pageIndex += 1;
      const nextTocUrl = `${baseUrl}?toc=${pageIndex}`;
      const pageDoc = await this.fetchDocument(nextTocUrl, { referer, signal });
      referer = nextTocUrl;
      const batch = parseTocEntriesFromDoc(pageDoc, nextTocUrl);
      lastBatchCount = batch.length;
      collected = collected.concat(batch);
      onProgress?.({
        phase: "paginate",
        loaded: Math.min(collected.length, totalCount),
        total: totalCount,
        page: pageIndex,
      });
    }

    const sorted = normalizeTocOldestFirst(collected, seriesMeta.firstChapterUrl);
    onProgress?.({ phase: "done", loaded: sorted.length, total: sorted.length });
    return sorted;
  }
}
