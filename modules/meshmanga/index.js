"use strict";

(() => {
  const SITE_ORIGIN = "https://meshmanga.com";
  const API_BASE = "https://appswat.com/v2/api/v2";
  const API_HOST = "appswat.com";
  const MEDIA_HOST = "appswat.com";
  const MODULE_ID = "meshmanga";
  const MAX_RESPONSE_BYTES = 8_000_000;
  const CHAPTER_PAGE_SIZE = 200;
  const MAX_CHAPTER_PAGES = 100;
  const CACHE_TTL_MS = 15_000;
  const responseCache = new Map();
  const responsePending = new Map();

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

  function positiveID(raw) {
    const value = String(raw ?? "").trim();
    return /^[1-9]\d{0,9}$/.test(value) ? value : "";
  }

  function seriesID(raw) {
    const direct = positiveID(raw);
    if (direct) return direct;
    try {
      const url = new URL(String(raw || ""));
      if (url.origin !== SITE_ORIGIN) return "";
      const match = url.pathname.match(/^\/series\/([1-9]\d{0,9})\/?$/);
      return match ? match[1] : "";
    } catch (_) {
      return "";
    }
  }

  function seriesURL(id) {
    const value = positiveID(id);
    if (!value) throw new Error("MeshManga returned an invalid series ID.");
    return SITE_ORIGIN + "/series/" + value;
  }

  function apiURL(path, params = {}) {
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return url;
  }

  async function responseJSON(rawURL) {
    if (typeof globalThis.fetchv2 !== "function") {
      throw new Error("MeshManga needs the Synthetiq request bridge.");
    }
    const url = safeHostURL(rawURL, API_HOST);
    if (!url || !url.pathname.startsWith("/v2/api/v2/")) {
      throw new Error("MeshManga rejected an unsafe API URL.");
    }
    const response = await globalThis.fetchv2(
      url.href,
      { Accept: "application/json" },
      "GET",
      null,
      { followRedirects: false, maxBytesHint: MAX_RESPONSE_BYTES },
    );
    const status = Number(response?.status || 0);
    if (!response || response.bodyDropped || Number(response.bodyBytes) > MAX_RESPONSE_BYTES) {
      throw new Error("MeshManga returned an unavailable or oversized response.");
    }
    if (response.finalUrl && !safeHostURL(response.finalUrl, API_HOST)) {
      throw new Error("MeshManga redirected its API request outside the allowed host.");
    }

    let body;
    if (typeof response.text === "function") body = await response.text();
    else if (typeof response.body === "string") body = response.body;
    else if (typeof response.json === "function") body = await response.json();
    else throw new Error("MeshManga returned an unreadable API response.");

    let payload = body;
    if (typeof body === "string") {
      if (body.length > MAX_RESPONSE_BYTES) {
        throw new Error("MeshManga exceeded the response size limit.");
      }
      try { payload = JSON.parse(body); }
      catch (_) { throw new Error("MeshManga returned invalid JSON."); }
    }
    if ((status && (status < 200 || status >= 300)) || response.ok === false) {
      const message = String(payload?.detail || payload?.error || payload?.message ||
        ("HTTP " + (status || "unavailable")));
      const error = new Error("MeshManga API request failed (" + message.slice(0, 120) + ").");
      error.status = status;
      throw error;
    }
    return payload;
  }

  async function requestJSON(url) {
    const key = url.href;
    const saved = responseCache.get(key);
    if (saved && Date.now() - saved.at < CACHE_TTL_MS) return saved.value;
    if (responsePending.has(key)) return responsePending.get(key);

    const work = (async () => {
      const value = await responseJSON(url.href);
      responseCache.set(key, { at: Date.now(), value });
      if (responseCache.size > 80) responseCache.delete(responseCache.keys().next().value);
      return value;
    })();
    responsePending.set(key, work);
    try { return await work; }
    finally { responsePending.delete(key); }
  }

  function textValue(value) {
    if (typeof value === "string") return value.trim();
    if (!value || typeof value !== "object") return "";
    return String(value.name || value.username || "").trim();
  }

  function safeMediaURL(raw) {
    const url = safeHostURL(raw, MEDIA_HOST);
    return url && url.pathname.startsWith("/v2/media/") ? url.href : "";
  }

  function bestPoster(raw) {
    return safeMediaURL(raw?.poster?.medium || raw?.poster?.thumbnail ||
      raw?.cover?.medium || raw?.cover?.thumbnail);
  }

  function mapSeries(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = positiveID(raw.id ?? raw.serie_id);
    const title = String(raw.title || "").trim();
    if (!id || !title || title.length > 240) return null;
    const url = seriesURL(id);
    const cover = bestPoster(raw);
    const item = { id, title, url, href: url, language: "ar" };
    if (cover) {
      item.image = cover;
      item.cover = cover;
      item.coverURL = cover;
    }
    const type = textValue(raw.type);
    const status = textValue(raw.status);
    if (type) item.type = type;
    if (status) item.status = status;
    if (Array.isArray(raw.genres)) {
      item.genres = raw.genres.map(textValue).filter(Boolean).slice(0, 40);
    }
    const rating = Number(raw.rating);
    if (Number.isFinite(rating)) item.rating = rating;
    const count = Number(raw.chapters_count);
    if (Number.isInteger(count) && count >= 0) item.chapterCount = count;
    return item;
  }

  function mapSeriesList(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    const seen = new Set();
    const items = [];
    for (const raw of rawItems) {
      const item = mapSeries(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return items;
  }

  function pageNumber(raw) {
    const number = Number(raw);
    return Number.isFinite(number) ? Math.min(1_000, Math.max(1, Math.floor(number))) : 1;
  }

  async function browseSeries(options = {}) {
    const page = pageNumber(options.page);
    const params = {
      page,
      page_size: 30,
      order_by: "-created_at",
    };
    if (options.search) params.search = options.search;
    if (options.hot) params.is_hot = "true";
    const payload = await requestJSON(apiURL("/series/", params));
    return {
      items: mapSeriesList(payload?.results),
      hasMore: Boolean(payload?.next),
      total: Number(payload?.count || 0),
    };
  }

  async function browseUpdated(page = 1) {
    const payload = await requestJSON(apiURL("/series/releases/", {
      page: pageNumber(page),
      page_size: 30,
    }));
    return {
      items: mapSeriesList(payload?.results),
      hasMore: Boolean(payload?.next),
      total: Number(payload?.count || 0),
    };
  }

  async function searchResults(query = "", page = 1) {
    const term = String(query || "").trim();
    if (!term) return { items: [], hasMore: false };
    if (term.length > 180) throw new Error("MeshManga search is too long.");
    return browseSeries({ search: term, page });
  }

  async function seriesData(rawID) {
    const id = seriesID(rawID);
    if (!id) throw new Error("Unknown MeshManga series identifier.");
    const payload = await requestJSON(apiURL("/series/" + id + "/"));
    if (!payload || positiveID(payload.id) !== id) {
      throw new Error("MeshManga could not find this series.");
    }
    return payload;
  }

  async function extractDetails(rawID) {
    const data = await seriesData(rawID);
    const id = positiveID(data.id);
    const title = String(data.title || "").trim();
    if (!title) throw new Error("MeshManga returned a series without a title.");
    const cover = bestPoster(data);
    const updated = Date.parse(String(data.updated_at || data.created_at || ""));
    const details = {
      id,
      title,
      altTitle: String(data.alternative || "").trim() || undefined,
      synopsis: String(data.story || "").slice(0, 8_000),
      author: textValue(data.author),
      artist: textValue(data.artist),
      status: textValue(data.status) || "unknown",
      type: textValue(data.type) || "manga",
      genres: Array.isArray(data.genres)
        ? data.genres.map(textValue).filter(Boolean).slice(0, 40) : [],
      rating: Number.isFinite(Number(data.rating)) ? Number(data.rating) : 0,
      views: Number.isFinite(Number(data.views_count)) ? Number(data.views_count) : 0,
      chapterCount: Number.isFinite(Number(data.chapters_count))
        ? Number(data.chapters_count) : 0,
      language: "ar",
      url: seriesURL(id),
    };
    if (cover) {
      details.image = cover;
      details.cover = cover;
      details.coverURL = cover;
    }
    if (Number.isFinite(updated)) details.updatedAt = new Date(updated).toISOString();
    return details;
  }

  function normalizeDigits(value) {
    const arabic = "٠١٢٣٤٥٦٧٨٩";
    const persian = "۰۱۲۳۴۵۶۷۸۹";
    return String(value ?? "").replace(/[٠-٩۰-۹]/g, (digit) => {
      const arabicIndex = arabic.indexOf(digit);
      return String(arabicIndex >= 0 ? arabicIndex : persian.indexOf(digit));
    });
  }

  function chapterNumber(value) {
    const normalized = normalizeDigits(value).trim();
    const match = normalized.match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)(?!\d)/);
    if (!match) return null;
    const number = Number(match[1].replace(",", "."));
    return Number.isFinite(number) && number >= 0 && number <= 100_000 ? number : null;
  }

  function chapterURL(id) {
    return SITE_ORIGIN + "/chapter/" + positiveID(id);
  }

  function mapChapter(raw, ownerID) {
    if (!raw || typeof raw !== "object") return null;
    const id = positiveID(raw.id);
    if (!id) return null;
    const title = String(raw.title || "").trim() || ("Chapter " + String(raw.chapter || ""));
    if (title.length > 240) return null;
    const url = chapterURL(id);
    const result = {
      id: MODULE_ID + ":" + ownerID + ":" + id,
      title,
      url,
      href: url,
      language: "ar",
    };
    const number = chapterNumber(raw.chapter);
    if (number !== null) result.number = number;
    const released = Date.parse(String(raw.created_at || ""));
    if (Number.isFinite(released)) result.releaseDate = new Date(released).toISOString();
    return result;
  }

  async function chapterListPage(ownerID, page) {
    return requestJSON(apiURL("/chapters/", {
      serie: ownerID,
      page_size: CHAPTER_PAGE_SIZE,
      page,
      order_by: "-created_at",
    }));
  }

  async function extractChapters(rawID) {
    const ownerID = seriesID(rawID);
    if (!ownerID) throw new Error("Unknown MeshManga series identifier.");
    const first = await chapterListPage(ownerID, 1);
    const initial = Array.isArray(first?.results) ? first.results : [];
    const count = Number(first?.count || initial.length);
    const pages = Math.max(1, Math.min(MAX_CHAPTER_PAGES,
      Math.ceil(Math.max(initial.length, count) / CHAPTER_PAGE_SIZE)));
    const rows = initial.slice();
    for (let start = 2; start <= pages; start += 4) {
      const batch = [];
      for (let page = start; page < start + 4 && page <= pages; page++) {
        batch.push(chapterListPage(ownerID, page));
      }
      const responses = await Promise.all(batch);
      for (const response of responses) {
        if (Array.isArray(response?.results)) rows.push(...response.results);
      }
    }
    const chapters = [];
    const seen = new Set();
    for (const raw of rows) {
      const chapter = mapChapter(raw, ownerID);
      if (!chapter || seen.has(chapter.id)) continue;
      seen.add(chapter.id);
      chapters.push(chapter);
    }
    return chapters;
  }

  function parseChapterReference(raw) {
    const value = String(raw || "").trim();
    let match = value.match(/^meshmanga:([1-9]\d{0,9}):([1-9]\d{0,9})$/i);
    if (match) return { seriesID: match[1], chapterID: match[2] };
    const direct = positiveID(value);
    if (direct) return { seriesID: "", chapterID: direct };
    try {
      const url = new URL(value);
      if (url.origin !== SITE_ORIGIN) return null;
      match = url.pathname.match(/^\/chapter\/([1-9]\d{0,9})\/?$/);
      return match ? { seriesID: "", chapterID: match[1] } : null;
    } catch (_) {
      return null;
    }
  }

  function panelURL(raw) {
    const url = safeHostURL(raw, MEDIA_HOST);
    if (!url || !/^\/v2\/media\/series\/[a-z0-9_.-]+\/chapters\/[a-z0-9_.-]+\/[a-z0-9_.-]+\.(?:webp|png|jpe?g)$/i.test(url.pathname)) {
      return "";
    }
    return url.href;
  }

  async function extractImages(rawChapterID) {
    const ref = parseChapterReference(rawChapterID);
    if (!ref) throw new Error("Unknown MeshManga chapter identifier.");
    const payload = await requestJSON(apiURL("/chapters/" + ref.chapterID + "/"));
    if (!payload || positiveID(payload.id) !== ref.chapterID) {
      throw new Error("MeshManga could not find this chapter.");
    }
    const ownerID = positiveID(payload.serie?.id);
    if (!ownerID || (ref.seriesID && ownerID !== ref.seriesID)) {
      throw new Error("MeshManga returned a chapter for a different series.");
    }
    const rows = Array.isArray(payload.images) ? payload.images : [];
    const seen = new Set();
    const images = [];
    for (const row of rows) {
      const url = panelURL(row?.image);
      const order = Number(row?.order);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      images.push({ order: Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER, url });
    }
    images.sort((a, b) => a.order - b.order);
    const urls = images.map((image) => image.url);
    if (!urls.length) throw new Error("MeshManga returned no page images for this chapter.");
    return urls;
  }

  async function discoveryHome() {
    const [latest, popular] = await Promise.all([
      browseSeries({ page: 1 }),
      browseSeries({ page: 1, hot: true }),
    ]);
    return {
      sections: [
        { id: "latest", title: "الأحدث", items: latest.items.slice(0, 18) },
        { id: "popular", title: "الأكثر قراءة", items: popular.items.slice(0, 18) },
      ],
    };
  }

  async function discoveryFeed(feedID, page = 1) {
    const feed = String(feedID || "").toLowerCase();
    if (feed === "latest") return browseSeries({ page });
    if (feed === "popular") return browseSeries({ page, hot: true });
    if (feed === "updated") return browseUpdated(page);
    throw new Error("Unknown MeshManga discovery feed.");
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
