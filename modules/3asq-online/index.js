// SPDX-License-Identifier: MIT
"use strict";

(() => {
    const BASE_URL = "https://3asq.online";
    const MAX_RESPONSE_BYTES = 6_000_000;
    const CACHE_TTL_MS = 60_000;
    const PAGE_CACHE = new Map();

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
        const html = await response.text();
        if (typeof html !== "string") throw new Error("3asq returned a non-text page");
        if (html.length > MAX_RESPONSE_BYTES) throw new Error("3asq response exceeded the module size limit");
        PAGE_CACHE.set(resolved, { at: Date.now(), html });
        if (PAGE_CACHE.size > 24) PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
        return html;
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
        return chapters;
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
            const chapters = parseChapterCandidates(html, String(id), href);
            return {
                id: String(id), title, url: href, href,
                description: description || "",
                ...(cover ? { image: cover, cover } : {}),
                ...(chapters.length ? { latestChapter: chapters[0].title } : {}),
                language: "ar",
            };
        },
        async extractChapters(id) {
            const href = seriesURL(id);
            const html = await fetchPage(href);
            return parseChapterCandidates(html, String(id), href);
        },
        async extractImages(id) {
            const href = chapterURL(String(id || ""));
            if (!href) throw new Error("Unknown chapter identifier");
            const html = await fetchPage(href);
            return parseChapterImages(html, href);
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
