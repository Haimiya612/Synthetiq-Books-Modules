// SPDX-License-Identifier: MIT
"use strict";

(() => {
    const BASE_URL = "https://3asq.online";
    const MAX_RESPONSE_BYTES = 16_777_216;
    const CACHE_TTL_MS = 60_000;
    const PAGE_CACHE = new Map();
    const PAGE_PENDING = new Map();
    const CHAPTER_CACHE = new Map();
    const CHAPTER_PENDING = new Map();

    function decodeHTML(value) {
        const named = {
            amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"',
            ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘",
            rdquo: "”", ldquo: "“", copy: "©", bull: "•",
        };
        return String(value || "").replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, (whole, entity) => {
            if (entity[0] === "#") {
                const hex = entity[1]?.toLowerCase() === "x";
                const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
                try { return Number.isFinite(code) ? String.fromCodePoint(code) : whole; }
                catch { return whole; }
            }
            return named[entity.toLowerCase()] ?? whole;
        });
    }

    function attribute(tag, name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const match = String(tag).match(new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))`, "i"));
        return match ? decodeHTML(match[1] ?? match[2] ?? match[3] ?? "") : "";
    }

    function plainText(markup) {
        return decodeHTML(String(markup || "")
            .replace(/<!--[\s\S]*?-->/g, " ")
            .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
            .replace(/<br\b[^>]*>/gi, "\n")
            .replace(/<\/(?:p|div|li|h[1-6]|tr)\s*>/gi, "\n")
            .replace(/<[^>]+>/g, " "))
            .replace(/[\t\r ]+/g, " ")
            .replace(/\n\s+/g, "\n")
            .trim();
    }

    function safeURL(raw, base = BASE_URL) {
        if (!raw) return "";
        try {
            const url = new URL(decodeHTML(raw).trim(), base);
            if (url.protocol !== "https:" || url.host.toLowerCase() !== "3asq.online") return "";
            url.hash = "";
            return url.href;
        } catch {
            return "";
        }
    }

    function seriesURL(id) {
        const slug = String(id || "").trim();
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(slug)) throw new Error("Unknown manga identifier");
        return `${BASE_URL}/manga/${slug}/`;
    }

    function seriesIDFromURL(raw) {
        const href = safeURL(raw);
        if (!href) return "";
        const parts = new URL(href).pathname.split("/").filter(Boolean);
        return parts.length === 2 && parts[0] === "manga" ? parts[1] : "";
    }

    function chapterURL(raw, expectedSeriesID = "") {
        const href = safeURL(raw);
        if (!href) return "";
        const parts = new URL(href).pathname.split("/").filter(Boolean);
        if (parts.length !== 3 || parts[0] !== "manga" ||
            !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(parts[1]) ||
            !/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/i.test(parts[2])) return "";
        if (expectedSeriesID && parts[1].toLowerCase() !== String(expectedSeriesID).toLowerCase()) return "";
        return href;
    }

    function imageSource(tag) {
        const srcset = attribute(tag, "data-srcset") || attribute(tag, "srcset");
        const srcsetURL = srcset ? srcset.split(",")[0].trim().split(/\s+/)[0] : "";
        return attribute(tag, "data-src") || attribute(tag, "data-lazy-src") ||
            attribute(tag, "data-original") || attribute(tag, "data-url") || srcsetURL ||
            attribute(tag, "src");
    }

    function coverURLFromTag(tag, pageURL) {
        const url = safeURL(imageSource(tag), pageURL);
        return url && new URL(url).pathname.startsWith("/wp-content/uploads/") ? url : "";
    }

    function pageImageURLFromTag(tag, pageURL) {
        const url = safeURL(imageSource(tag), pageURL);
        if (!url) return "";
        return /\/wp-content\/uploads\/wp-manga\/data\//i.test(new URL(url).pathname) ? url : "";
    }

    async function fetchPage(rawURL) {
        const resolved = safeURL(rawURL);
        if (!resolved) throw new Error("Unsupported 3asq URL");
        const cached = PAGE_CACHE.get(resolved);
        if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.html;
        if (PAGE_PENDING.has(resolved)) return PAGE_PENDING.get(resolved);

        const request = (async () => {
            if (typeof globalThis.fetchv2 !== "function") {
                throw new Error("The Synthetiq request bridge is unavailable");
            }
            const response = await globalThis.fetchv2(
                resolved,
                { Accept: "text/html,application/xhtml+xml" },
                "GET",
                null,
                { followRedirects: true, maxBytesHint: MAX_RESPONSE_BYTES },
            );
            const status = Number(response?.status || 0);
            if (!response || response.bodyDropped || response.ok === false ||
                (status && (status < 200 || status >= 300))) {
                throw new Error(`3asq request failed (${status || response?.error || "network error"})`);
            }
            if (response.finalUrl && !safeURL(response.finalUrl)) {
                throw new Error("3asq redirected outside its allowed host");
            }
            if (Number(response.bodyBytes) > MAX_RESPONSE_BYTES) {
                throw new Error("3asq response exceeded the module size limit");
            }
            const body = typeof response.text === "function" ? await response.text() : response.body;
            if (typeof body !== "string") throw new Error("3asq returned a non-text page");
            if (body.length > MAX_RESPONSE_BYTES) throw new Error("3asq response exceeded the module size limit");
            PAGE_CACHE.set(resolved, { at: Date.now(), html: body });
            if (PAGE_CACHE.size > 24) PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
            return body;
        })();
        PAGE_PENDING.set(resolved, request);
        try { return await request; }
        finally { PAGE_PENDING.delete(resolved); }
    }

    function searchURL(query, page, orderby) {
        const url = new URL(`${BASE_URL}/`);
        url.searchParams.set("post_type", "wp-manga");
        url.searchParams.set("s", query);
        if (orderby) url.searchParams.set("m_orderby", orderby);
        if (page > 1) url.searchParams.set("paged", String(page));
        return url.href;
    }

    function hasMorePages(html, page, itemCount) {
        const nextPage = page + 1;
        for (const match of String(html || "").matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
            const tag = match[0].match(/^<a\b[^>]*>/i)?.[0] || "";
            const href = safeURL(attribute(tag, "href"));
            if (!href) continue;
            const url = new URL(href);
            const label = plainText(match[0]).toLowerCase();
            if (url.searchParams.get("paged") === String(nextPage)) return true;
            if (url.pathname.match(new RegExp(`/page/${nextPage}/?$`))) return true;
            if (/^(?:older|next|أقدم|التالي)$/i.test(label)) return true;
        }
        return itemCount >= 20;
    }

    function parseMangaItems(html) {
        const byID = new Map();
        for (const match of String(html || "").matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
            const full = match[0];
            const tag = full.match(/^<a\b[^>]*>/i)?.[0] || "";
            const href = safeURL(attribute(tag, "href"));
            const id = seriesIDFromURL(href);
            if (!id) continue;

            const inner = full.replace(/^<a\b[^>]*>/i, "").replace(/<\/a\s*>$/i, "");
            const imageTag = inner.match(/<img\b[^>]*>/i)?.[0] || "";
            const title = plainText(inner) || attribute(imageTag, "alt") || attribute(tag, "title") ||
                id.replace(/-/g, " ");
            if (!title || title.length > 180) continue;
            const cover = coverURLFromTag(imageTag, href);
            const item = { id, title, url: href, href, language: "ar" };
            if (cover) { item.image = cover; item.cover = cover; }

            const existing = byID.get(id);
            if (!existing || (existing.title === id.replace(/-/g, " ") && title !== existing.title)) {
                byID.set(id, { ...existing, ...item });
            } else if (existing && cover && !existing.cover) {
                existing.image = cover;
                existing.cover = cover;
            }
        }
        return [...byID.values()];
    }

    function metaContent(html, key, value) {
        for (const match of String(html || "").matchAll(/<meta\b[^>]*>/gi)) {
            const tag = match[0];
            if (attribute(tag, key).toLowerCase() === value.toLowerCase()) return attribute(tag, "content");
        }
        return "";
    }

    function firstTagText(html, tagName) {
        const expression = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, "i");
        const match = String(html || "").match(expression);
        return match ? plainText(match[1]) : "";
    }

    function chapterNumber(label, slug) {
        const normalize = (value) => String(value).replace(/[٠-٩۰-۹]/g, (digit) => {
            const arabic = "٠١٢٣٤٥٦٧٨٩".indexOf(digit);
            return String(arabic >= 0 ? arabic : "۰۱۲۳۴۵۶۷۸۹".indexOf(digit));
        });
        const match = normalize(`${label || ""} ${slug || ""}`).match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)(?!\d)/);
        return match ? Number(match[1].replace(",", ".")) : 0;
    }

    function parseChapterCandidates(html, seriesId, baseURL) {
        const parentPath = new URL(seriesURL(seriesId)).pathname;
        const chapters = [];
        const seen = new Set();
        const add = (raw, label) => {
            const href = chapterURL(raw, seriesId);
            if (!href || !new URL(href).pathname.startsWith(parentPath) || seen.has(href)) return;
            seen.add(href);
            const slug = new URL(href).pathname.split("/").filter(Boolean)[2];
            const title = plainText(label) || slug;
            chapters.push({ id: href, title, number: chapterNumber(title, slug), href, url: href, language: "ar" });
        };

        for (const match of String(html || "").matchAll(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)) {
            const full = match[0];
            const tag = full.match(/^<a\b[^>]*>/i)?.[0] || "";
            add(attribute(tag, "href"), full.replace(/^<a\b[^>]*>/i, "").replace(/<\/a\s*>$/i, ""));
        }
        for (const match of String(html || "").matchAll(/<option\b[^>]*>[\s\S]*?<\/option\s*>/gi)) {
            const full = match[0];
            const tag = full.match(/^<option\b[^>]*>/i)?.[0] || "";
            add(attribute(tag, "value"), full.replace(/^<option\b[^>]*>/i, "").replace(/<\/option\s*>$/i, ""));
        }
        return chapters.sort((a, b) => b.number - a.number);
    }

    function chapterPageCount(html, pageURL) {
        let maximum = 1;
        for (const match of String(html || "").matchAll(/<a\b[^>]*>/gi)) {
            const tag = match[0];
            const dataPage = Number(attribute(tag, "data-page"));
            if (Number.isInteger(dataPage) && dataPage > maximum) maximum = dataPage;
            const rawHref = attribute(tag, "href");
            if (!rawHref) continue;
            try {
                const url = new URL(rawHref, pageURL);
                if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "3asq.online") continue;
                const queryPage = Number(url.searchParams.get("t"));
                if (Number.isInteger(queryPage) && queryPage > maximum) maximum = queryPage;
            } catch (_) {}
        }
        return Math.min(100, Math.max(1, maximum));
    }

    async function fetchChapterListPage(seriesID, page) {
        if (typeof globalThis.fetchv2 !== "function") {
            throw new Error("The Synthetiq request bridge is unavailable");
        }
        const seriesHref = seriesURL(seriesID);
        const pageNumber = Math.min(100, Math.max(1, Math.floor(Number(page) || 1)));
        const endpoint = `${seriesHref}ajax/chapters/?t=${pageNumber}`;
        const response = await globalThis.fetchv2(
            endpoint,
            {
                Accept: "text/html,application/xhtml+xml",
                "X-Requested-With": "XMLHttpRequest",
                Referer: seriesHref,
            },
            "POST",
            null,
            { followRedirects: true, maxBytesHint: MAX_RESPONSE_BYTES },
        );
        const status = Number(response?.status || 0);
        if (!response || response.bodyDropped || response.ok === false ||
            (status && (status < 200 || status >= 300))) {
            throw new Error(`3asq chapter request failed (${status || response?.error || "network error"})`);
        }
        if (response.finalUrl && !safeURL(response.finalUrl)) {
            throw new Error("3asq redirected outside its allowed host");
        }
        if (Number(response.bodyBytes) > MAX_RESPONSE_BYTES) {
            throw new Error("3asq chapter response exceeded the module size limit");
        }
        const body = typeof response.text === "function" ? await response.text() : response.body;
        if (typeof body !== "string") throw new Error("3asq returned a non-text chapter list");
        if (body.length > MAX_RESPONSE_BYTES) throw new Error("3asq chapter response exceeded the module size limit");
        return body;
    }

    function parseChapterImages(html, pageURL) {
        const images = [];
        const seen = new Set();
        for (const match of String(html || "").matchAll(/<img\b[^>]*>/gi)) {
            const url = pageImageURLFromTag(match[0], pageURL);
            if (url && !seen.has(url)) { seen.add(url); images.push(url); }
        }
        return images;
    }

    // The provider page can populate its chapter list and reader images after
    // the initial HTTP document is delivered. pagev2 provides the hydrated DOM
    // when the lightweight fetch bridge only sees the first/latest buttons.
    function captureSeriesChapters(expectedSeriesID) {
        const seriesID = String(expectedSeriesID || "").toLowerCase();
        const expectedPath = `/manga/${seriesID}/`;
        const currentPath = `${String(location.pathname || "").replace(/\/+$/, "")}/`;
        if (location.hostname.toLowerCase() !== "3asq.online" || currentPath !== expectedPath) {
            return { error: "3asq opened an unexpected manga page.", url: location.href, chapters: [] };
        }
        const byURL = new Map();
        for (const node of Array.from(document.querySelectorAll("a[href]"))) {
            let url;
            try { url = new URL(node.getAttribute("href"), location.href); }
            catch (_) { continue; }
            const parts = url.pathname.split("/").filter(Boolean);
            if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "3asq.online" ||
                parts.length !== 3 || parts[0] !== "manga" || parts[1].toLowerCase() !== seriesID ||
                !/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/i.test(parts[2])) continue;
            url.hash = "";
            const title = String(node.innerText || node.textContent || "").replace(/\s+/g, " ").trim() || parts[2];
            const previous = byURL.get(url.href);
            const generic = /^(?:الفصل الأول|الفصل الأحدث)$/i.test(previous?.title || "");
            if (!previous || (generic && !/^(?:الفصل الأول|الفصل الأحدث)$/i.test(title))) {
                const match = `${title} ${parts[2]}`.match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)(?!\d)/);
                byURL.set(url.href, {
                    id: url.href,
                    title,
                    number: match ? Number(match[1].replace(",", ".")) : 0,
                    href: url.href,
                    url: url.href,
                    language: "ar",
                });
            }
        }
        const chapters = [...byURL.values()].sort((a, b) => b.number - a.number);
        return { url: location.href, chapters };
    }

    function captureReaderImages(expectedSeriesID, expectedChapterID) {
        const seriesID = String(expectedSeriesID || "").toLowerCase();
        const chapterID = String(expectedChapterID || "").toLowerCase();
        const expectedPath = `/manga/${seriesID}/${chapterID}/`;
        const currentPath = `${String(location.pathname || "").replace(/\/+$/, "")}/`;
        if (location.hostname.toLowerCase() !== "3asq.online" || currentPath !== expectedPath) {
            return { error: "3asq opened an unexpected chapter page.", url: location.href, images: [] };
        }
        const images = [];
        const seen = new Set();
        for (const node of Array.from(document.querySelectorAll(".reading-content img.wp-manga-chapter-img, img.wp-manga-chapter-img"))) {
            const candidates = [
                node.currentSrc,
                node.getAttribute("data-src"),
                node.getAttribute("data-lazy-src"),
                node.getAttribute("data-original"),
                node.getAttribute("src"),
            ];
            let url = null;
            for (const candidate of candidates) {
                if (!candidate) continue;
                try {
                    const parsed = new URL(String(candidate).trim(), location.href);
                    if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "3asq.online" &&
                        /\/wp-content\/uploads\/WP-manga\/data\//i.test(parsed.pathname) &&
                        /\.(?:jpe?g|png|webp)$/i.test(parsed.pathname)) {
                        url = parsed.href;
                        break;
                    }
                } catch (_) {}
            }
            if (!url || seen.has(url)) continue;
            seen.add(url);
            const idMatch = String(node.id || "").match(/image-(\d+)/i);
            const altMatch = String(node.getAttribute("alt") || "").match(/page\s+(\d+)/i);
            const order = Number(idMatch?.[1] || altMatch?.[1] || images.length);
            images.push({ order, url });
        }
        images.sort((a, b) => a.order - b.order);
        return { url: location.href, images: images.map((image) => image.url) };
    }

    async function pageSnapshot(rawURL, returnScript, waitForSelector, settleMilliseconds) {
        if (typeof globalThis.pagev2 !== "function") {
            throw new Error("3asq needs the Synthetiq page bridge for this page.");
        }
        const result = await globalThis.pagev2({
            url: rawURL,
            headers: {},
            timeoutMilliseconds: 12_000,
            settleMilliseconds,
            includeHTML: false,
            captureResponseBodies: false,
            maxEntries: 4,
            maxResponseCharacters: MAX_RESPONSE_BYTES,
            ...(waitForSelector ? { waitForSelector } : {}),
            returnScript,
        });
        let data = result?.evaluatedData;
        if (typeof data === "string") {
            try { data = JSON.parse(data); }
            catch (_) { throw new Error("3asq returned invalid browser page data."); }
        }
        if (!data || typeof data !== "object") {
            const reason = String(result?.error || result?.message || "no page data").slice(0, 140);
            throw new Error(`3asq page did not finish loading (${reason}).`);
        }
        if (data.error) throw new Error(String(data.error).slice(0, 160));
        const reported = safeURL(data.url);
        const expected = new URL(rawURL);
        if (!reported || new URL(reported).pathname.replace(/\/+$/, "") !== expected.pathname.replace(/\/+$/, "")) {
            throw new Error("3asq returned data for a different page.");
        }
        return data;
    }

    function chaptersFromSnapshot(data, seriesID) {
        const chapters = [];
        const seen = new Set();
        for (const raw of Array.isArray(data?.chapters) ? data.chapters : []) {
            const href = chapterURL(raw?.href || raw?.url || raw?.id, seriesID);
            if (!href || seen.has(href)) continue;
            seen.add(href);
            const slug = new URL(href).pathname.split("/").filter(Boolean)[2];
            const title = plainText(raw?.title) || slug;
            chapters.push({
                id: href, title,
                number: Number.isFinite(Number(raw?.number)) ? Number(raw.number) : chapterNumber(title, slug),
                href, url: href, language: "ar",
            });
        }
        return chapters.sort((a, b) => b.number - a.number);
    }

    async function chaptersFor(seriesID) {
        const id = String(seriesID || "");
        const href = seriesURL(id);
        const cached = CHAPTER_CACHE.get(id);
        if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.chapters.slice();
        if (CHAPTER_PENDING.has(id)) return (await CHAPTER_PENDING.get(id)).slice();
        const request = (async () => {
            let chapters = [];
            let ajaxError = null;
            try {
                const firstPageHTML = await fetchChapterListPage(id, 1);
                chapters = parseChapterCandidates(firstPageHTML, id, href);
                const pageCount = chapterPageCount(firstPageHTML, href);
                for (let page = 2; page <= pageCount; page += 2) {
                    const pageNumbers = [page, page + 1].filter((value) => value <= pageCount);
                    const pageHTML = await Promise.all(pageNumbers.map((value) => fetchChapterListPage(id, value)));
                    for (const html of pageHTML) chapters.push(...parseChapterCandidates(html, id, href));
                }
                const unique = new Map();
                for (const chapter of chapters) unique.set(chapter.href, chapter);
                chapters = [...unique.values()].sort((a, b) => b.number - a.number);
            } catch (error) {
                ajaxError = error;
                chapters = [];
            }

            // Fall back to the public HTML response if the site's chapter API
            // is unavailable, then try the browser bridge for its hydrated list.
            if (chapters.length <= 2) {
                const html = await fetchPage(href);
                const publicPageChapters = parseChapterCandidates(html, id, href);
                if (publicPageChapters.length > chapters.length) chapters = publicPageChapters;
            }
            if (chapters.length <= 2 && typeof globalThis.pagev2 === "function") {
                try {
                    const data = await pageSnapshot(
                        href,
                        `(${captureSeriesChapters.toString()})(${JSON.stringify(id)})`,
                        "#manga-chapters-holder .wp-manga-chapter a",
                        250,
                    );
                    const hydrated = chaptersFromSnapshot(data, id);
                    if (hydrated.length > chapters.length) chapters = hydrated;
                } catch (_) {
                    // Keep the chapters already returned by the direct API or page.
                }
            }
            if (chapters.length <= 2 && ajaxError) {
                throw new Error("3asq's full chapter list could not be loaded through its chapter endpoint.");
            }
            CHAPTER_CACHE.set(id, { at: Date.now(), chapters });
            if (CHAPTER_CACHE.size > 40) CHAPTER_CACHE.delete(CHAPTER_CACHE.keys().next().value);
            return chapters;
        })();
        CHAPTER_PENDING.set(id, request);
        try { return (await request).slice(); }
        finally { CHAPTER_PENDING.delete(id); }
    }

    function safePageImage(raw, pageURL) {
        const url = safeURL(raw, pageURL);
        if (!url) return "";
        const parsed = new URL(url);
        return /\/wp-content\/uploads\/WP-manga\/data\//i.test(parsed.pathname) &&
            /\.(?:jpe?g|png|webp)$/i.test(parsed.pathname) ? url : "";
    }

    async function readerImages(chapterHref) {
        const parts = new URL(chapterHref).pathname.split("/").filter(Boolean);
        const seriesID = parts[1];
        const chapterID = parts[2];
        let images = parseChapterImages(await fetchPage(chapterHref), chapterHref);
        if (!images.length && typeof globalThis.pagev2 === "function") {
            const data = await pageSnapshot(
                chapterHref,
                `(${captureReaderImages.toString()})(${JSON.stringify(seriesID)},${JSON.stringify(chapterID)})`,
                "img.wp-manga-chapter-img",
                350,
            );
            images = (Array.isArray(data.images) ? data.images : [])
                .map((raw) => safePageImage(raw, chapterHref)).filter(Boolean);
        }
        if (!images.length) throw new Error("3asq did not return any manga panels for this chapter.");
        // 3asq serves these public image URLs without a Referer. Bare URLs let
        // Books use its native image loader and cache instead of a custom-header path.
        return images;
    }

    function pageNumber(value) {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(100, Math.max(1, Math.floor(number))) : 1;
    }

    async function searchResults(query = "", page = 1) {
        const requestedPage = pageNumber(page);
        const rawQuery = String(query || "").trim();
        const orderby = rawQuery === "__feed:latest" ? "latest" :
            rawQuery === "__feed:popular" ? "views" : "";
        const term = orderby ? "" : rawQuery;
        const html = await fetchPage(searchURL(term, requestedPage, orderby));
        const items = parseMangaItems(html);
        return { items, hasMore: hasMorePages(html, requestedPage, items.length) };
    }

    const api = {
        searchResults,
        async extractDetails(id) {
            const href = seriesURL(id);
            const html = await fetchPage(href);
            const title = firstTagText(html, "h1") ||
                plainText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || "") ||
                String(id).replace(/-/g, " ");
            const description = metaContent(html, "name", "description") ||
                metaContent(html, "property", "og:description");
            const cover = safeURL(metaContent(html, "property", "og:image") ||
                metaContent(html, "name", "twitter:image"), href);
            const chapters = await chaptersFor(String(id));
            return {
                id: String(id), title, url: href, href,
                description: description || "",
                ...(cover ? { image: cover, cover } : {}),
                chapterCount: chapters.length,
                ...(chapters.length ? { latestChapter: chapters[0].title } : {}),
                language: "ar",
            };
        },
        async extractChapters(id) {
            return chaptersFor(String(id));
        },
        async extractImages(id) {
            const href = chapterURL(String(id || ""));
            if (!href) throw new Error("Unknown chapter identifier");
            return readerImages(href);
        },
        async discoveryHome() {
            const [latest, popular] = await Promise.all([
                searchResults("__feed:latest", 1),
                searchResults("__feed:popular", 1),
            ]);
            return {
                sections: [
                    { id: "latest", title: "أحدث الإضافات", items: latest.items },
                    { id: "popular", title: "الأكثر مشاهدة", items: popular.items },
                ],
            };
        },
        async discoveryFeed(feedID, page = 1) {
            if (feedID !== "latest" && feedID !== "popular") return { items: [], hasMore: false };
            return searchResults(feedID === "latest" ? "__feed:latest" : "__feed:popular", pageNumber(page));
        },
    };

    globalThis.SynthetiqModule = api;
    Object.assign(globalThis, api);
})();
