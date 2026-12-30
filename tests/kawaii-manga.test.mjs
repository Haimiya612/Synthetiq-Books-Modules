import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { validate } from '../scripts/validate.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = await readFile(new URL('../modules/kawaii-manga/index.js', import.meta.url), 'utf8');
const site = 'https://kawaiimanga.org';
const cdn = 'https://manga-cdn.kawaii-anime.com';
const token = 'fixture-reader-session-token-for-tests-1234567890';

const catalogueItem = {
  slug: 'housekeeping',
  title: 'Housekeeping',
  coverUrl: `${cdn}/manga/housekeeping/cover.webp`,
  mainChapterCount: 2,
  status: 'ongoing',
  rating: 4.2,
  genres: ['دراما', 'غموض'],
};

const series = {
  id: 'mxn654r80yb975',
  slug: 'housekeeping',
  title: 'Housekeeping',
  titleEn: 'Housekeeping',
  description: 'Fixture description',
  author: 'Fixture Author',
  artist: 'Fixture Artist',
  type: 'manhwa',
  status: 'ongoing',
  updatedAt: '2026-12-30T00:00:00.000Z',
  coverUrl: catalogueItem.coverUrl,
  genres: catalogueItem.genres,
  rating: 4.2,
  viewCount: 3643,
  mainChapterCount: 2,
  chapters: [
    { id: 'mxn654wz0hh34q', number: 1, title: 'الفصل 1', pageCount: 2, language: 'ar', createdAt: '2026-12-30T00:00:00.000Z' },
    { id: 'mxn654za9d3ock', number: 2, title: 'الفصل 2', pageCount: 1, language: 'ar', createdAt: '2026-12-30T00:00:00.000Z' },
  ],
};

function load() {
  const calls = [];
  const pageTasks = [];
  const context = vm.createContext({ URL, URLSearchParams, Date, Map, Promise });
  context.fetchv2 = async (rawURL, headers, method, body, options) => {
    const url = new URL(String(rawURL));
    calls.push({ url, headers, method, body, options });
    let payload;
    if (url.pathname === '/api/manga/token') {
      payload = { token, expiresIn: 600, level: 'pv', ts: 'watch' };
    } else if (url.pathname === '/api/manga/own') {
      const action = url.searchParams.get('action');
      if (action === 'search') payload = { results: [catalogueItem] };
      else if (action === 'browse') payload = { results: [catalogueItem], totalCount: 1, page: Number(url.searchParams.get('page')), hasMore: false };
      else if (action === 'series') payload = series;
      else throw new Error(`Unexpected Kawaii API action: ${action}`);
    } else {
      throw new Error(`Unexpected Kawaii URL: ${url.href}`);
    }
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, finalUrl: url.href, bodyBytes: text.length, text: async () => text };
  };
  context.pagev2 = async (task) => {
    pageTasks.push(task);
    const readerURL = new URL(task.url);
    return {
      evaluatedData: JSON.stringify({
        url: `${readerURL.origin}${readerURL.pathname}`,
        images: [
          `${cdn}/manga/housekeeping/chapters/1/002.webp?expires=fixture`,
          `${cdn}/manga/housekeeping/chapters/1/001.webp?expires=fixture`,
          'https://outside.invalid/manga/housekeeping/chapters/1/003.webp',
        ],
      }),
    };
  };
  new vm.Script(source).runInContext(context);
  return { api: context.SynthetiqModule, calls, pageTasks };
}

test('Kawaii module assets and manifest pass repository validation', async () => {
  const result = await validate(root);
  assert.equal(result.modules.length, 3);
  assert.ok(result.modules.some((entry) => entry.id === 'kawaii-manga-org-v1'));
});

test('search and discovery use the provider API and return safe catalog items', async () => {
  const { api, calls } = load();
  const search = await api.searchResults('Housekeeping');
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].id, 'housekeeping');
  assert.equal(search.items[0].coverURL, catalogueItem.coverUrl);
  assert.equal(calls.find((call) => call.url.pathname.endsWith('/token')).headers['x-ts-diag'], 'quick');
  const searchRequest = calls.find((call) => call.url.searchParams.get('action') === 'search');
  assert.equal(searchRequest.url.searchParams.get('q'), 'Housekeeping');
  assert.equal(searchRequest.headers['x-app-token'], token);
  assert.equal(searchRequest.method, 'GET');
  const home = await api.discoveryHome();
  assert.deepEqual(Array.from(home.sections, (section) => section.id), ['latest', 'popular']);
  assert.equal(home.sections[0].items[0].id, 'housekeeping');
});

test('details and chapters preserve provider metadata and stable chapter IDs', async () => {
  const { api } = load();
  const details = await api.extractDetails('housekeeping');
  assert.equal(details.title, 'Housekeeping');
  assert.equal(details.author, 'Fixture Author');
  assert.equal(details.coverURL, catalogueItem.coverUrl);
  const chapters = await api.extractChapters('housekeeping');
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].number, 1);
  assert.equal(chapters[0].url, `${site}/reader/housekeeping/1`);
  assert.equal(chapters[0].id, `${site}/reader/housekeeping/1`);
});

test('chapter images come through pagev2, are validated and sorted', async () => {
  const { api, pageTasks } = load();
  const chapters = await api.extractChapters('housekeeping');
  const images = await api.extractImages(chapters[0].id);
  assert.deepEqual(Array.from(images), [
    {
      url: `${cdn}/manga/housekeeping/chapters/1/001.webp?expires=fixture`,
      headers: { Referer: `${site}/reader/housekeeping/1` },
    },
    {
      url: `${cdn}/manga/housekeeping/chapters/1/002.webp?expires=fixture`,
      headers: { Referer: `${site}/reader/housekeeping/1` },
    },
  ]);
  assert.equal(pageTasks.length, 1);
  assert.equal(pageTasks[0].url, `${site}/reader/housekeeping/1`);
  assert.equal(pageTasks[0].waitForResponseURLIncludes, 'https://manga-api.kawaii-anime.com/api/manga/own?action=pages');
  assert.match(pageTasks[0].returnScript, /captureReaderImages/);
  assert.equal(pageTasks[0].captureResponseBodies, false);
  // IDs from beta.1 remain readable during the transition.
  assert.equal((await api.extractImages('kawaii-manga:housekeeping:mxn654wz0hh34q:1:2')).length, 2);
  assert.equal(pageTasks.length, 1);
});

test('invalid chapter and title identifiers never trigger page navigation', async () => {
  const { api, pageTasks } = load();
  await assert.rejects(api.extractDetails('https://outside.invalid/manga/housekeeping'), /Unknown Kawaii Manga title/);
  await assert.rejects(api.extractImages('https://outside.invalid/reader/housekeeping/1'), /Unknown Kawaii Manga chapter/);
  assert.equal(pageTasks.length, 0);
});
