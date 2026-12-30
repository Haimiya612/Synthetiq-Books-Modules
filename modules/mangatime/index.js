"use strict";

(() => {
  const SITE_ORIGIN = "https://mangatime.org";
  const SITE_HOST = "mangatime.org";
  const MODULE_ID = "mangatime";
  const SUPPORTED_TYPES = ["manga", "manhwa", "manhua", "webtoon", "comic"];
  const MAX_RESPONSE_BYTES = 8_000_000;
  const CACHE_TTL_MS = 30_000;
  const SEARCH_PAGE_SIZE = 24;
  const BROWSE_PAGE_SIZE = 48;
  const MAX_SEARCH_PAGES = 60;
  const MAX_BROWSE_PAGES = 1_000;
  const MAX_CHAPTER_PAGES = 100;
  const responseCache = new Map();
  const responsePending = new Map();
  const seriesCache = new Map();
  const seriesPending = new Map();
  const imageCache = new Map();
  const imagePending = new Map();
  const searchStates = new Map();

  function safeSiteURL(raw) {
    try {
      const url = new URL(String(raw || ""), SITE_ORIGIN);
      if (url.protocol !== "https:" || url.hostname.toLowerCase() !== SITE_HOST ||
          url.username || url.password || url.port) return null;
      url.hash = "";
      return url;
    } catch (_) {
      return null;
    }
  }

  function safeSlug(raw) {
    const slug = String(raw || "").trim().toLowerCase();
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : "";
  }

  function supportedType(raw) {
    const value = String(raw || "").trim().toLowerCase();
    return SUPPORTED_TYPES.includes(value) ? value : "";
  }

  function numberText(raw) {
    const value = String(raw ?? "").trim().replace(/[٠-٩۰-۹]/g, (digit) => {
      const arabic = "٠١٢٣٤٥٦٧٨٩".indexOf(digit);
      return String(arabic >= 0 ? arabic : "۰۱۲۳۴۵۶۷۸۹".indexOf(digit));
    }).replace(",", ".");
    if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,4})?$/.test(value)) return "";
    const number = Number(value);
    return Number.isFinite(number) && number <= 100_000 ? String(number) : "";
  }

  function routeURL(type, slug) {
    const kind = supportedType(type);
    const key = safeSlug(slug);
    if (!kind || !key) throw new Error("MangaTime returned an invalid title route.");
    return `${SITE_ORIGIN}/${kind}/${key}`;
  }

  function chapterURL(type, slug, rawNumber) {
    const number = numberText(rawNumber);
    if (!number) throw new Error("MangaTime returned an invalid chapter number.");
    return `${routeURL(type, slug)}/chapter/${encodeURIComponent(number)}`;
  }

  function trpcURL(procedure, input) {
    const encoded = encodeURIComponent(JSON.stringify({ 0: { json: input } }));
    return `${SITE_ORIGIN}/api/trpc/${procedure}?batch=1&input=${encoded}`;
  }

  async function responseJSON(rawURL) {
    if (typeof globalThis.fetchv2 !== "function") {
      throw new Error("MangaTime needs the Synthetiq request bridge.");
    }
    const url = safeSiteURL(rawURL);
    if (!url || !url.pathname.startsWith("/api/trpc/")) {
      throw new Error("MangaTime rejected an unsafe API URL.");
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
      throw new Error("MangaTime returned an unavailable or oversized response.");
    }
    if (response.finalUrl && !safeSiteURL(response.finalUrl)) {
      throw new Error("MangaTime redirected its API request outside the allowed host.");
    }
    let body;
    if (typeof response.text === "function") body = await response.text();
    else if (typeof response.body === "string") body = response.body;
    else if (typeof response.json === "function") body = await response.json();
    else throw new Error("MangaTime returned an unreadable API response.");

    let payload = body;
    if (typeof body === "string") {
      if (body.length > MAX_RESPONSE_BYTES) throw new Error("MangaTime exceeded the response size limit.");
      try { payload = JSON.parse(body); }
      catch (_) { throw new Error("MangaTime returned invalid JSON."); }
    }
    if ((status && (status < 200 || status >= 300)) || response.ok === false) {
      throw new Error(`MangaTime request failed (HTTP ${status || "unavailable"}).`);
    }
    const result = Array.isArray(payload) ? payload[0] : payload;
    if (result?.error) {
      const message = String(result.error?.json?.message || result.error?.message || "Provider error");
      throw new Error(`MangaTime request failed (${message.slice(0, 140)}).`);
    }
    const data = result?.result?.data?.json;
    if (!data || typeof data !== "object") throw new Error("MangaTime returned an empty API result.");
    return data;
  }

  async function requestJSON(rawURL) {
    const url = safeSiteURL(rawURL);
    if (!url) throw new Error("MangaTime rejected an unsafe request URL.");
    const key = url.href;
    const saved = responseCache.get(key);
    if (saved && Date.now() - saved.at < CACHE_TTL_MS) return saved.value;
    if (responsePending.has(key)) return responsePending.get(key);
    const work = (async () => {
      const value = await responseJSON(key);
      responseCache.set(key, { at: Date.now(), value });
      if (responseCache.size > 120) responseCache.delete(responseCache.keys().next().value);
      return value;
    })();
    responsePending.set(key, work);
    try { return await work; }
    finally { responsePending.delete(key); }
  }

  function textValue(raw) {
    if (typeof raw === "string") return raw.trim();
    if (!raw || typeof raw !== "object") return "";
    return String(raw.name || raw.title || "").trim();
  }

  function coverURL(raw) {
    const url = safeSiteURL(raw);
    return url && url.pathname.startsWith("/uploads/") ? url.href : "";
  }

  function routeParts(raw) {
    const url = safeSiteURL(raw);
    if (!url) return null;
    const match = url.pathname.match(/^\/(manga|manhwa|manhua|webtoon|comic)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/chapter\/((?:0|[1-9]\d{0,5})(?:\.\d{1,4})?))?\/?$/i);
    if (!match) return null;
    return {
      type: supportedType(match[1]),
      slug: safeSlug(match[2]),
      number: match[3] ? numberText(match[3]) : "",
    };
  }

  function parseSeriesReference(raw) {
    const value = String(raw || "").trim();
    const internal = value.match(/^mangatime:(manga|manhwa|manhua|webtoon|comic):([a-z0-9]+(?:-[a-z0-9]+)*)$/i);
    if (internal) return { type: supportedType(internal[1]), slug: safeSlug(internal[2]) };
    const route = routeParts(value);
    if (route && route.slug) return { type: route.type, slug: route.slug };
    const slug = safeSlug(value);
    return slug ? { type: "", slug } : null;
  }

  function mapSeries(raw) {
    if (!raw || typeof raw !== "object") return null;
    const slug = safeSlug(raw.slug);
    const type = supportedType(raw.type || raw.kind);
    const title = String(raw.nameEn || raw.title || raw.nameAr || "").trim();
    if (!slug || !type || !title || title.length > 240) return null;
    const path = String(raw.routePath || "").trim();
    if (path) {
      const route = routeParts(path);
      if (!route || route.slug !== slug || route.type !== type || route.number) return null;
    }
    const url = routeURL(type, slug);
    const cover = coverURL(raw.coverUrl || raw.cover || raw.image);
    const item = {
      id: `${MODULE_ID}:${type}:${slug}`,
      title,
      url,
      href: url,
      language: "ar",
      type,
    };
    const status = String(raw.status || raw.completionStatus || "").trim();
    if (status) item.status = status;
    const count = Number(raw.chapterCount ?? raw.stats?.chapterCount ?? raw.webChapterCount);
    if (Number.isInteger(count) && count >= 0) item.chapterCount = count;
    if (raw.rating != null && Number.isFinite(Number(raw.rating))) item.rating = Number(raw.rating);
    const genres = Array.isArray(raw.genres) ? raw.genres.map(textValue).filter(Boolean).slice(0, 40) : [];
    if (genres.length) item.genres = genres;
    if (cover) { item.image = cover; item.cover = cover; item.coverURL = cover; }
    return item;
  }

  function mapSeriesList(rows) {
    if (!Array.isArray(rows)) return [];
    const seen = new Set();
    const result = [];
    for (const raw of rows) {
      const item = mapSeries(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      result.push(item);
    }
    return result;
  }

  async function seriesData(rawReference) {
    const reference = parseSeriesReference(rawReference);
    if (!reference) throw new Error("Unknown MangaTime title identifier.");
    const saved = seriesCache.get(reference.slug);
    if (saved && Date.now() - saved.at < CACHE_TTL_MS) return saved.value;
    if (seriesPending.has(reference.slug)) return seriesPending.get(reference.slug);
    const work = (async () => {
      const data = await requestJSON(trpcURL("content.getSeriesBySlug", { slug: reference.slug }));
      if (!data || safeSlug(data.slug) !== reference.slug || !supportedType(data.type)) {
        throw new Error("MangaTime could not find this page-image title.");
      }
      if (reference.type && reference.type !== supportedType(data.type)) {
        throw new Error("MangaTime returned a title under a different route type.");
      }
      seriesCache.set(reference.slug, { at: Date.now(), value: data });
      if (seriesCache.size > 80) seriesCache.delete(seriesCache.keys().next().value);
      return data;
    })();
    seriesPending.set(reference.slug, work);
    try { return await work; }
    finally { seriesPending.delete(reference.slug); }
  }

  function normalizeDigits(value) {
    return String(value ?? "").replace(/[٠-٩۰-۹]/g, (digit) => {
      const arabic = "٠١٢٣٤٥٦٧٨٩".indexOf(digit);
      return String(arabic >= 0 ? arabic : "۰۱۲۳۴۵۶۷۸۹".indexOf(digit));
    });
  }

  function chapterNumber(raw) {
    const direct = numberText(raw);
    if (direct) return direct;
    const match = normalizeDigits(raw).match(/(?:^|[^\d])(\d{1,6}(?:[.,]\d{1,4})?)(?!\d)/);
    return match ? numberText(match[1]) : "";
  }

  function chapterIsReadable(raw) {
    if (!raw || typeof raw !== "object" || raw.isBlocked === true) return false;
    return !(raw.isPremium === true && raw.isUnlocked !== true);
  }

  function mapChapter(raw, type, slug, ownerID) {
    if (!chapterIsReadable(raw)) return null;
    const number = chapterNumber(raw.number ?? raw.chapterNumber ?? raw.title);
    if (!number) return null;
    if (raw.seriesId && String(raw.seriesId) !== String(ownerID)) return null;
    const url = chapterURL(type, slug, number);
    const title = String(raw.title || `الفصل ${number}`).trim();
    const chapter = {
      id: `${MODULE_ID}:${type}:${slug}:${number}`,
      title: title.length <= 240 ? title : `الفصل ${number}`,
      number: Number(number),
      url,
      href: url,
      language: String(raw.language || "ar").slice(0, 24),
    };
    const pageCount = Number(raw.pageCount);
    if (Number.isInteger(pageCount) && pageCount >= 0 && pageCount <= 10_000) chapter.pageCount = pageCount;
    const published = Date.parse(String(raw.publishedAt || raw.createdAt || ""));
    if (Number.isFinite(published)) chapter.releaseDate = new Date(published).toISOString();
    return chapter;
  }

  async function extractDetails(rawReference) {
    const data = await seriesData(rawReference);
    const type = supportedType(data.type);
    const slug = safeSlug(data.slug);
    const title = String(data.nameEn || data.title || data.nameAr || "").trim();
    if (!type || !slug || !title) throw new Error("MangaTime returned an incomplete title.");
    const cover = coverURL(data.coverUrl);
    const stats = data.stats && typeof data.stats === "object" ? data.stats : {};
    const details = {
      id: `${MODULE_ID}:${type}:${slug}`,
      title,
      altTitle: String(data.nameAr || data.nameEn || "").trim() || undefined,
      synopsis: String(data.description || "").slice(0, 8_000),
      author: String(data.author || "").trim(),
      artist: String(data.artist || "").trim(),
      status: String(data.status || "unknown"),
      type,
      genres: Array.isArray(data.genres) ? data.genres.map(textValue).filter(Boolean).slice(0, 40) : [],
      rating: stats.rating != null && Number.isFinite(Number(stats.rating)) ? Number(stats.rating) : 0,
      views: Number.isFinite(Number(stats.views)) ? Number(stats.views) : 0,
      chapterCount: Number(data.webChapterCount ?? stats.chapterCount ?? 0) || 0,
      language: "ar",
      url: routeURL(type, slug),
    };
    const creator = Array.isArray(data.creators) ? data.creators.map(textValue).filter(Boolean) : [];
    if (!details.author && creator.length) details.author = creator[0];
    if (cover) { details.image = cover; details.cover = cover; details.coverURL = cover; }
    const updated = Date.parse(String(data.updatedAt || data.lastChapterAt || ""));
    if (Number.isFinite(updated)) details.updatedAt = new Date(updated).toISOString();
    return details;
  }

  async function chapterListPage(seriesID, cursor) {
    const input = { seriesId: seriesID, limit: -1, includeUnavailable: true };
    if (cursor != null) input.cursor = cursor;
    return requestJSON(trpcURL("content.getChapters", input));
  }

  async function extractChapters(rawReference) {
    const reference = parseSeriesReference(rawReference);
    if (!reference) throw new Error("Unknown MangaTime title identifier.");
    const series = await seriesData(rawReference);
    const ownerID = String(series.id || "");
    if (!/^[a-f0-9]{16,40}$/i.test(ownerID)) throw new Error("MangaTime returned an invalid title ID.");
    const rows = [];
    const seenRows = new Set();
    const cursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_CHAPTER_PAGES; page += 1) {
      const result = await chapterListPage(ownerID, cursor);
      const chunk = Array.isArray(result?.chapters) ? result.chapters : [];
      for (const raw of chunk) {
        const key = String(raw?.id || `${raw?.number}:${raw?.title || ""}`);
        if (!seenRows.has(key)) { seenRows.add(key); rows.push(raw); }
      }
      if (result?.hasMore !== true || result?.nextCursor == null || !chunk.length) break;
      const next = JSON.stringify(result.nextCursor);
      if (cursors.has(next)) break;
      cursors.add(next);
      cursor = result.nextCursor;
    }
    const chapters = [];
    const seen = new Set();
    for (const raw of rows) {
      const chapter = mapChapter(raw, reference.type || supportedType(series.type), reference.slug, ownerID);
      if (!chapter || seen.has(chapter.id)) continue;
      seen.add(chapter.id);
      chapters.push(chapter);
    }
    return chapters;
  }

  function parseChapterReference(rawReference) {
    const value = String(rawReference || "").trim();
    const internal = value.match(/^mangatime:(manga|manhwa|manhua|webtoon|comic):([a-z0-9]+(?:-[a-z0-9]+)*):((?:0|[1-9]\d{0,5})(?:\.\d{1,4})?)$/i);
    if (internal) return { type: supportedType(internal[1]), slug: safeSlug(internal[2]), number: numberText(internal[3]) };
    const route = routeParts(value);
    return route?.number ? route : null;
  }

  function safePanelURL(raw, slug, number, chapterID) {
    const url = safeSiteURL(raw);
    if (!url || !/\.(?:webp|png|jpe?g)$/i.test(url.pathname)) return "";
    const slugRoute = url.pathname.match(/^\/uploads\/chapter\/([a-z0-9]+(?:-[a-z0-9]+)*)\/((?:0|[1-9]\d{0,5})(?:\.\d{1,4})?)\/[^/]+$/i);
    const legacyRoute = url.pathname.match(/^\/uploads\/chapters\/([a-f0-9]{24})\/[^/]+$/i);
    const matchesSlugRoute = slugRoute && safeSlug(slugRoute[1]) === slug && numberText(slugRoute[2]) === number;
    const matchesLegacyRoute = legacyRoute && /^[a-f0-9]{24}$/i.test(String(chapterID || "")) &&
      legacyRoute[1].toLowerCase() === String(chapterID).toLowerCase();
    if (!matchesSlugRoute && !matchesLegacyRoute) return "";
    url.searchParams.set("w", "1080");
    url.searchParams.set("format", "webp");
    url.searchParams.set("q", "75");
    return url.href;
  }

  async function extractImages(rawChapterReference) {
    const reference = parseChapterReference(rawChapterReference);
    if (!reference) throw new Error("Unknown MangaTime chapter identifier.");
    const key = `${reference.type}:${reference.slug}:${reference.number}`;
    const saved = imageCache.get(key);
    if (saved && Date.now() - saved.at < CACHE_TTL_MS) return saved.images.slice();
    if (imagePending.has(key)) return (await imagePending.get(key)).slice();
    const work = (async () => {
      const result = await requestJSON(trpcURL("content.getChapterPagesWeb", {
        seriesSlug: reference.slug,
        chapterNumber: Number(reference.number),
      }));
      if (safeSlug(result.seriesSlug) !== reference.slug || numberText(result.number) !== reference.number) {
        throw new Error("MangaTime returned panels for a different chapter.");
      }
      const chapterID = String(result.id || "");
      if (result.isBlocked === true) throw new Error("This MangaTime chapter is unavailable.");
      if (result.isPremium === true && result.isUnlocked !== true) {
        throw new Error("This MangaTime chapter requires provider access.");
      }
      const rows = Array.isArray(result.pages) ? result.pages : [];
      const images = [];
      const seen = new Set();
      for (const raw of rows) {
        const url = safePanelURL(raw, reference.slug, reference.number, chapterID);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        images.push(url);
      }
      const expectedCount = Number(result.pageCount);
      if (!images.length) throw new Error("MangaTime returned no panels for this chapter.");
      if (Number.isInteger(expectedCount) && expectedCount > 0 && images.length !== expectedCount) {
        throw new Error(`MangaTime returned ${images.length} of ${expectedCount} chapter panels. Retry this chapter later.`);
      }
      imageCache.set(key, { at: Date.now(), images });
      if (imageCache.size > 80) imageCache.delete(imageCache.keys().next().value);
      return images;
    })();
    imagePending.set(key, work);
    try { return (await work).slice(); }
    finally { imagePending.delete(key); }
  }

  async function searchPage(term, requestedPage) {
    const key = term.toLocaleLowerCase();
    let state = searchStates.get(key);
    if (!state || Date.now() - state.at >= CACHE_TTL_MS) {
      state = { at: Date.now(), pages: new Map(), pending: null };
      searchStates.set(key, state);
      if (searchStates.size > 40) searchStates.delete(searchStates.keys().next().value);
    }
    const targetPage = Math.min(MAX_SEARCH_PAGES, Math.max(1, requestedPage));
    if (state.pending) await state.pending;
    if (!state.pages.has(targetPage)) {
      const work = (async () => {
        if (!state.pages.has(1)) state.pages.set(1, await fetchSearchPage(term, null));
        while (state.pages.size < targetPage) {
          const currentPage = state.pages.size;
          const previous = state.pages.get(currentPage);
          if (!previous?.nextCursor) break;
          state.pages.set(currentPage + 1, await fetchSearchPage(term, previous.nextCursor));
        }
      })();
      state.pending = work;
      try { await work; }
      finally { state.pending = null; }
    }
    return state.pages.get(targetPage) || { items: [], hasMore: false };
  }

  async function fetchSearchPage(term, cursor) {
    const input = {
      query: term,
      feed: "visual",
      kinds: SUPPORTED_TYPES,
      completionStatus: [],
      genreGroups: [],
      sort: "relevance",
      limit: SEARCH_PAGE_SIZE,
    };
    if (cursor != null) input.cursor = cursor;
    const payload = await requestJSON(trpcURL("search.searchWorks", input));
    const items = mapSeriesList(payload?.items);
    return { items, hasMore: Boolean(payload?.nextCursor), nextCursor: payload?.nextCursor ?? null };
  }

  async function searchResults(query = "", page = 1) {
    const term = String(query || "").trim();
    if (!term) return { items: [], hasMore: false };
    if (term.length > 160) throw new Error("MangaTime search is too long.");
    const requestedPage = Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page))) : 1;
    const result = await searchPage(term, requestedPage);
    return { items: result.items, hasMore: result.hasMore };
  }

  async function homepageData() {
    return requestJSON(trpcURL("homepage.getHomepage", {}));
  }

  async function allMangasPage(page = 1) {
    const number = Number.isFinite(Number(page))
      ? Math.min(MAX_BROWSE_PAGES, Math.max(1, Math.floor(Number(page)))) : 1;
    const payload = await requestJSON(trpcURL("search.searchSeries", {
      filters: {
        genres: [],
        type: SUPPORTED_TYPES,
        sortBy: "popularity-desc",
        rating: {},
        yearRange: {},
        chapterCount: {},
      },
      limit: BROWSE_PAGE_SIZE,
      page: number,
      sortBy: "popularity",
      sortOrder: "desc",
    }));
    return {
      items: mapSeriesList(payload?.results),
      hasMore: Boolean(payload?.hasMore),
      total: Number(payload?.totalCount || 0),
      page: Number(payload?.currentPage || number),
      totalPages: Number(payload?.totalPages || 0),
    };
  }

  async function discoveryHome() {
    const [data, allMangas] = await Promise.all([homepageData(), allMangasPage(1)]);
    const sections = [];
    const hero = mapSeries(data?.hero?.featured?.series);
    if (hero) sections.push({ id: "featured", title: "مختارة", items: [hero] });
    for (const raw of Array.isArray(data?.sections) ? data.sections : []) {
      const items = mapSeriesList(raw?.items);
      if (!items.length) continue;
      sections.push({
        id: String(raw.key || `section-${sections.length}`),
        title: String(raw.title || "MangaTime"),
        items,
      });
    }
    if (allMangas.items.length) {
      sections.push({ id: "all-mangas", title: "All Mangas", items: allMangas.items });
    }
    return { sections };
  }

  async function discoveryFeed(feedID, page = 1) {
    const aliases = { latest: "recent", updated: "recent", featured: "popular", staff: "staff_picks" };
    const requested = String(feedID || "").trim().toLowerCase();
    const key = aliases[requested] || requested;
    if (!["popular", "trending", "staff_picks", "recent"].includes(key)) {
      if (key === "all-mangas") return allMangasPage(page);
      throw new Error("Unknown MangaTime discovery feed.");
    }
    const pageNumber = Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page))) : 1;
    if (pageNumber > 1) return { items: [], hasMore: false };
    const data = await homepageData();
    const section = (Array.isArray(data?.sections) ? data.sections : []).find((item) => item?.key === key);
    return { items: mapSeriesList(section?.items), hasMore: false };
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
