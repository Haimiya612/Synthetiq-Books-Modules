"use strict";

(() => {
  const SITE_ORIGIN = "https://kawaiimanga.org";
  const API_BASE = "https://manga-api.kawaii-anime.com/api/manga";
  const API_HOST = "manga-api.kawaii-anime.com";
  const CDN_HOST = "manga-cdn.kawaii-anime.com";
  const APP_KEY = "km_2026_live";
  const MODULE_ID = "kawaii-manga";
  const MAX_RESPONSE_BYTES = 4_000_000;
  const CACHE_TTL_MS = 30_000;
  const PAGE_CACHE_TTL_MS = 30_000;
  const responseCache = new Map();
  const responsePending = new Map();
  const pageCache = new Map();
  const pagePending = new Map();
  let tokenState = null;
  let tokenPending = null;

  function safeSlug(value) {
    const slug = String(value || "").trim().toLowerCase();
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : "";
  }

  function safeHostURL(raw, hostname) {
    try {
      const url = new URL(String(raw || ""));
      if (url.protocol !== "https:" || url.hostname.toLowerCase() !== hostname ||
          url.username || url.password || url.port) return null;
      url.hash = "";
      return url;
    } catch (_) {
      return null;
    }
  }

  function coverURL(raw) {
    const url = safeHostURL(raw, CDN_HOST);
    return url && url.pathname.startsWith("/manga/") ? url.href : null;
  }

  function chapterNumber(value) {
    const raw = String(value ?? "").trim();
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return null;
    const number = Number(raw);
    return Number.isFinite(number) && number >= 0 && number <= 100_000
      ? { number, text: String(number) }
      : null;
  }

  function readerURL(slugValue, numberValue) {
    const slug = safeSlug(slugValue);
    const chapter = chapterNumber(numberValue);
    if (!slug || !chapter) throw new Error("Kawaii Manga returned an invalid chapter identity.");
    return `${SITE_ORIGIN}/reader/${slug}/${encodeURIComponent(chapter.text)}`;
  }

  async function responseJSON(url, headers) {
    if (typeof globalThis.fetchv2 !== "function") {
      throw new Error("Kawaii Manga needs the Synthetiq request bridge.");
    }
    const response = await globalThis.fetchv2(
      url,
      headers,
      "GET",
      null,
      { followRedirects: false, maxBytesHint: MAX_RESPONSE_BYTES },
    );
    const status = Number(response?.status || 0);
    if (!response || response.bodyDropped || Number(response.bodyBytes) > MAX_RESPONSE_BYTES) {
      throw new Error("Kawaii Manga returned an unavailable or oversized response.");
    }
    if (response.finalUrl) {
      const finalURL = safeHostURL(response.finalUrl, API_HOST);
      if (!finalURL) throw new Error("Kawaii Manga redirected its API request outside the allowed host.");
    }

    let body;
    if (typeof response.text === "function") body = await response.text();
    else if (typeof response.body === "string") body = response.body;
    else if (typeof response.json === "function") body = await response.json();
    else throw new Error("Kawaii Manga returned an unreadable API response.");

    let payload = body;
    if (typeof body === "string") {
      if (body.length > MAX_RESPONSE_BYTES) throw new Error("Kawaii Manga exceeded the response size limit.");
      try { payload = JSON.parse(body); }
      catch (_) { throw new Error("Kawaii Manga returned invalid JSON."); }
    }
    if (status && (status < 200 || status >= 300) || response.ok === false) {
      const message = String(payload?.error || payload?.message || `HTTP ${status || "unavailable"}`);
      const error = new Error(`Kawaii Manga API request failed (${message.slice(0, 120)}).`);
      error.status = status;
      throw error;
    }
    return payload;
  }

  async function getToken() {
    if (tokenState && Date.now() < tokenState.expiresAt) return tokenState.value;
    if (tokenPending) return tokenPending;
    tokenPending = (async () => {
      const endpoint = `${API_BASE}/token`;
      const payload = await responseJSON(endpoint, {
        "x-app-key": APP_KEY,
        "x-ts-diag": "quick",
        Accept: "application/json",
      });
      const value = typeof payload?.token === "string" ? payload.token : "";
      const seconds = Number(payload?.expiresIn || 0);
      if (!value || !Number.isFinite(seconds) || seconds <= 0) {
        throw new Error("Kawaii Manga did not provide a usable reader session.");
      }
      const safeLifetime = Math.max(30, Math.min(480, seconds - 60));
      tokenState = { value, expiresAt: Date.now() + safeLifetime * 1000 };
      return value;
    })();
    try { return await tokenPending; }
    finally { tokenPending = null; }
  }

  async function requestAction(action, params = {}) {
    if (!["browse", "search", "series"].includes(action)) {
      throw new Error("Kawaii Manga module requested an unsupported API action.");
    }
    const key = `${action}:${JSON.stringify(params)}`;
    const saved = responseCache.get(key);
    if (saved && Date.now() - saved.at < CACHE_TTL_MS) return saved.value;
    if (responsePending.has(key)) return responsePending.get(key);

    const work = (async () => {
      const url = new URL(`${API_BASE}/own`);
      url.searchParams.set("action", action);
      for (const [name, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await getToken();
        try {
          const value = await responseJSON(url.href, {
            "x-app-key": APP_KEY,
            "x-app-token": token,
            Accept: "application/json",
          });
          responseCache.set(key, { at: Date.now(), value });
          if (responseCache.size > 80) responseCache.delete(responseCache.keys().next().value);
          return value;
        } catch (error) {
          if (Number(error?.status) === 401 && attempt === 0) {
            if (tokenState?.value === token) tokenState = null;
            continue;
          }
          throw error;
        }
      }
      throw new Error("Kawaii Manga session expired. Retry the request.");
    })();
    responsePending.set(key, work);
    try { return await work; }
    finally { responsePending.delete(key); }
  }

  function mapItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = safeSlug(raw.slug || raw.id);
    const title = String(raw.title || "").trim();
    if (!id || !title || title.length > 240) return null;
    const cover = coverURL(raw.coverUrl || raw.cover);
    const item = {
      id,
      title,
      url: `${SITE_ORIGIN}/manga/${id}`,
      href: `${SITE_ORIGIN}/manga/${id}`,
      language: "ar",
    };
    if (cover) {
      item.image = cover;
      item.cover = cover;
      item.coverURL = cover;
    }
    if (Number.isFinite(Number(raw.mainChapterCount ?? raw.chapterCount))) {
      item.chapterCount = Number(raw.mainChapterCount ?? raw.chapterCount);
    }
    if (typeof raw.status === "string") item.status = raw.status;
    if (Number.isFinite(Number(raw.rating))) item.rating = Number(raw.rating);
    if (Array.isArray(raw.genres)) item.genres = raw.genres.map(String).slice(0, 40);
    return item;
  }

  function mapItems(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    const seen = new Set();
    const items = [];
    for (const raw of rawItems) {
      const item = mapItem(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return items;
  }

  function pageNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(100, Math.max(1, Math.floor(number))) : 1;
  }

  async function searchResults(query = "", page = 1) {
    const term = String(query || "").trim();
    if (!term) return { items: [], hasMore: false };
    if (term.length > 160) throw new Error("Kawaii Manga search is too long.");
    if (pageNumber(page) > 1) return { items: [], hasMore: false };
    const payload = await requestAction("search", { q: term });
    return { items: mapItems(payload?.results), hasMore: false };
  }

  async function browse(sort, page = 1) {
    const requestedPage = pageNumber(page);
    const payload = await requestAction("browse", {
      page: requestedPage,
      limit: 30,
      sort,
    });
    return {
      items: mapItems(payload?.results),
      hasMore: Boolean(payload?.hasMore),
      total: Number(payload?.totalCount || 0),
    };
  }

  async function discoveryHome() {
    const [latest, popular] = await Promise.all([
      browse("latest", 1),
      browse("popular", 1),
    ]);
    return {
      sections: [
        { id: "latest", title: "الأحدث", items: latest.items.slice(0, 18) },
        { id: "popular", title: "الأكثر مشاهدة", items: popular.items.slice(0, 18) },
      ],
    };
  }

  async function discoveryFeed(feedID, page = 1) {
    const sort = String(feedID || "").toLowerCase();
    if (!["latest", "popular", "added", "rating", "alphabetical"].includes(sort)) {
      throw new Error("Unknown Kawaii Manga discovery feed.");
    }
    return browse(sort, page);
  }

  async function seriesData(rawID) {
    const slug = safeSlug(rawID);
    if (!slug) throw new Error("Unknown Kawaii Manga title identifier.");
    const payload = await requestAction("series", { slug });
    if (!payload || safeSlug(payload.slug) !== slug) {
      throw new Error("Kawaii Manga could not find this title.");
    }
    return payload;
  }

  async function extractDetails(id) {
    const data = await seriesData(id);
    const title = String(data.title || "").trim();
    if (!title) throw new Error("Kawaii Manga returned a title without a name.");
    const cover = coverURL(data.coverUrl);
    const updated = Date.parse(String(data.updatedAt || ""));
    const details = {
      id: safeSlug(data.slug),
      title,
      altTitle: String(data.titleEn || "").trim() || undefined,
      synopsis: String(data.description || "").slice(0, 6000),
      author: String(data.author || "").trim(),
      artist: String(data.artist || "").trim(),
      status: String(data.status || "unknown"),
      type: String(data.type || "manga"),
      genres: Array.isArray(data.genres) ? data.genres.map(String).slice(0, 40) : [],
      rating: Number.isFinite(Number(data.rating)) ? Number(data.rating) : 0,
      views: Number.isFinite(Number(data.viewCount)) ? Number(data.viewCount) : 0,
      chapterCount: Number.isFinite(Number(data.mainChapterCount ?? data.chapterCount))
        ? Number(data.mainChapterCount ?? data.chapterCount) : 0,
      language: "ar",
      url: `${SITE_ORIGIN}/manga/${safeSlug(data.slug)}`,
    };
    if (cover) {
      details.cover = cover;
      details.coverURL = cover;
      details.image = cover;
    }
    if (Number.isFinite(updated)) details.releaseYear = new Date(updated).getFullYear();
    return details;
  }

  function chapterIdentity(slug, chapter) {
    const apiID = String(chapter?.id || "").trim();
    const number = chapterNumber(chapter?.number);
    const pageCount = Number(chapter?.pageCount || 0);
    if (!/^[a-z0-9_-]{1,100}$/i.test(apiID) || !number ||
        !Number.isInteger(pageCount) || pageCount < 0 || pageCount > 999) return null;
    return `${MODULE_ID}:${slug}:${apiID}:${number.text}:${pageCount}`;
  }

  async function extractChapters(id) {
    const data = await seriesData(id);
    const slug = safeSlug(data.slug);
    const source = Array.isArray(data.chapters) ? data.chapters : [];
    const chapters = [];
    const seen = new Set();
    for (const raw of source) {
      const chapterID = chapterIdentity(slug, raw);
      const number = chapterNumber(raw?.number);
      if (!chapterID || !number || seen.has(chapterID)) continue;
      seen.add(chapterID);
      const url = readerURL(slug, number.text);
      const chapter = {
        // Books integrations use the source's stable reader URL as chapter identity.
        id: url,
        title: String(raw.title || `الفصل ${number.text}`).trim(),
        number: number.number,
        url,
        href: url,
        language: String(raw.language || "ar"),
      };
      const timestamp = Date.parse(String(raw.createdAt || ""));
      if (Number.isFinite(timestamp)) chapter.releaseDate = new Date(timestamp).toISOString();
      if (Number.isFinite(Number(raw.pageCount))) chapter.pageCount = Number(raw.pageCount);
      chapters.push(chapter);
    }
    return chapters;
  }

  function parseChapterReference(value) {
    const raw = String(value || "").trim();
    const match = raw.match(/^kawaii-manga:([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9_-]{1,100}):(\d+(?:\.\d+)?):(\d{1,3})$/i);
    if (match) {
      const number = chapterNumber(match[3]);
      return number ? {
        slug: safeSlug(match[1]), apiID: match[2], number: number.text, pageCount: Number(match[4]),
      } : null;
    }
    try {
      const url = new URL(raw);
      if (url.origin !== SITE_ORIGIN) return null;
      const route = url.pathname.match(/^\/reader\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(\d+(?:\.\d+)?)\/?$/i);
      if (!route) return null;
      const number = chapterNumber(route[2]);
      return number ? { slug: safeSlug(route[1]), apiID: "", number: number.text, pageCount: 0 } : null;
    } catch (_) {
      return null;
    }
  }

  function captureReaderImages(expectedSlug, expectedNumber) {
    const expectedPath = `/reader/${expectedSlug}/${expectedNumber}`;
    const currentPath = String(location.pathname || "").replace(/\/+$/, "");
    if (currentPath !== expectedPath) {
      throw new Error("Kawaii Manga opened a different chapter page.");
    }
    const pageTitle = String(document.title || "");
    if (/just a moment|access denied|attention required|security check/i.test(pageTitle)) {
      throw new Error("Kawaii Manga requires a browser check before this chapter can load.");
    }
    const expectedImagePath = `/manga/${expectedSlug}/chapters/${expectedNumber}/`;
    const images = [];
    const seen = new Set();
    for (const node of Array.from(document.querySelectorAll("img"))) {
      const candidate = node.currentSrc || node.getAttribute("src") ||
        node.getAttribute("data-src") || node.getAttribute("data-original") || "";
      if (!candidate) continue;
      try {
        const url = new URL(candidate, location.href);
        if (url.protocol !== "https:" || url.hostname !== "manga-cdn.kawaii-anime.com" ||
            !url.pathname.startsWith(expectedImagePath) || !/\/\d{3,4}\.webp$/i.test(url.pathname)) continue;
        if (!seen.has(url.href)) {
          seen.add(url.href);
          images.push({ number: Number(url.pathname.match(/\/(\d{3,4})\.webp$/i)?.[1] || 0), url: url.href });
        }
      } catch (_) {}
    }
    images.sort((a, b) => a.number - b.number);
    return {
      url: `${location.origin}${currentPath}`,
      images: images.map((image) => image.url),
      title: pageTitle,
    };
  }

  function validatedImages(rawImages, slug, number) {
    if (!Array.isArray(rawImages)) return [];
    const prefix = `/manga/${slug}/chapters/${number}/`;
    const seen = new Set();
    const images = [];
    for (const value of rawImages) {
      const url = safeHostURL(value, CDN_HOST);
      if (!url || !url.pathname.startsWith(prefix)) continue;
      const match = url.pathname.match(/\/(\d{3,4})\.webp$/i);
      if (!match || seen.has(url.href)) continue;
      seen.add(url.href);
      images.push({ number: Number(match[1]), url: url.href });
    }
    images.sort((a, b) => a.number - b.number);
    const referer = `${SITE_ORIGIN}/reader/${slug}/${encodeURIComponent(number)}`;
    return images.map((image) => ({
      url: image.url,
      headers: { Referer: referer },
    }));
  }

  async function pageSnapshot(ref, settleMilliseconds) {
    if (typeof globalThis.pagev2 !== "function") {
      throw new Error("Kawaii Manga chapter images need Synthetiq page bridge support.");
    }
    const url = readerURL(ref.slug, ref.number);
    const imagePath = `/manga/${ref.slug}/chapters/${ref.number}/`;
    const snapshot = await globalThis.pagev2({
      url,
      headers: {},
      timeoutMilliseconds: 25_000,
      settleMilliseconds,
      includeHTML: false,
      captureResponseBodies: false,
      maxEntries: 4,
      maxResponseCharacters: MAX_RESPONSE_BYTES,
      waitForSelector: `img[src*='${imagePath}']`,
      waitForResponseURLIncludes: `${API_BASE}/own?action=pages`,
      returnScript: `(${captureReaderImages.toString()})(${JSON.stringify(ref.slug)},${JSON.stringify(ref.number)})`,
    });
    let data = snapshot?.evaluatedData;
    if (typeof data === "string") {
      try { data = JSON.parse(data); }
      catch (_) { throw new Error("Kawaii Manga reader returned invalid page data."); }
    }
    if (!data || typeof data !== "object") {
      const reason = String(snapshot?.error || snapshot?.message || "no reader data").slice(0, 160);
      throw new Error(`Kawaii Manga chapter did not finish loading (${reason}).`);
    }
    if (data.error) throw new Error(String(data.error).slice(0, 180));
    const expectedURL = readerURL(ref.slug, ref.number);
    const reported = safeHostURL(data.url, "kawaiimanga.org");
    if (!reported || `${reported.origin}${reported.pathname.replace(/\/+$/, "")}` !== expectedURL) {
      throw new Error("Kawaii Manga returned an unexpected chapter page.");
    }
    return validatedImages(data.images, ref.slug, ref.number);
  }

  async function imagesFor(ref) {
    const key = `${ref.slug}:${ref.apiID}:${ref.number}:${ref.pageCount}`;
    const saved = pageCache.get(key);
    if (saved && Date.now() - saved.at < PAGE_CACHE_TTL_MS) return saved.images;
    if (pagePending.has(key)) return pagePending.get(key);
    const work = (async () => {
      let images = await pageSnapshot(ref, 900);
      if (ref.pageCount && images.length !== ref.pageCount) images = await pageSnapshot(ref, 1_800);
      if (!images.length) throw new Error("Kawaii Manga returned no chapter images.");
      if (ref.pageCount && images.length !== ref.pageCount) {
        throw new Error(`Kawaii Manga loaded ${images.length} of ${ref.pageCount} chapter pages. Retry this chapter later.`);
      }
      pageCache.set(key, { at: Date.now(), images });
      if (pageCache.size > 24) pageCache.delete(pageCache.keys().next().value);
      return images;
    })();
    pagePending.set(key, work);
    try { return await work; }
    finally { pagePending.delete(key); }
  }

  async function extractImages(chapterID) {
    let ref = parseChapterReference(chapterID);
    if (!ref) throw new Error("Unknown Kawaii Manga chapter identifier.");
    if (!ref.apiID || !ref.pageCount) {
      const data = await seriesData(ref.slug);
      const chapter = (Array.isArray(data.chapters) ? data.chapters : [])
        .find((item) => Number(item?.number) === Number(ref.number));
      if (!chapter) throw new Error("Kawaii Manga could not resolve this chapter.");
      const chapterID = chapterIdentity(ref.slug, chapter);
      ref = parseChapterReference(chapterID);
      if (!ref) throw new Error("Kawaii Manga returned an invalid chapter record.");
    }
    return imagesFor(ref);
  }

  const handlers = {
    searchResults,
    extractDetails,
    extractChapters,
    extractImages,
    discoveryHome,
    discoveryFeed,
  };
  globalThis.SynthetiqModule = handlers;
  Object.assign(globalThis, handlers);
})();
