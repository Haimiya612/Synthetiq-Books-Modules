(() => {
  "use strict";
  const base = "https://raw.githubusercontent.com/Haimiya612/Synthetiq-Books-Modules/main/modules/reader-diagnostic/";
  const id = "reader-diagnostic-sample";
  const chapterId = id + "-chapter-1";
  const item = () => ({
    id, title: "Reader diagnostic", url: id, href: id,
    image: base + "icon.png", cover: base + "icon.png",
    description: "Two original test pages for verifying the Books reader. No third-party content.",
    language: "en"
  });
  const api = {
    async searchResults(query = "", page = 1) {
      const match = "reader diagnostic test sample".includes(String(query).trim().toLowerCase());
      return {items: Number(page) === 1 && match ? [item()] : [], hasMore: false};
    },
    async extractDetails(value) {
      if (value !== id) throw new Error("Unknown diagnostic title");
      return item();
    },
    async extractChapters(value) {
      return value === id ? [{id: chapterId, href: chapterId, url: chapterId, number: 1, title: "Reader check", language: "en"}] : [];
    },
    async extractImages(value) {
      return value === chapterId ? [base + "pages/01.png", base + "pages/02.png"] : [];
    },
    async discoveryHome() {
      return {sections: [{id: "diagnostics", title: "Reader diagnostics", items: [item()]}]};
    },
    async discoveryFeed(feedId, page = 1) {
      return {items: feedId === "diagnostics" && Number(page) === 1 ? [item()] : [], hasMore: false};
    }
  };
  globalThis.SynthetiqModule = api;
  Object.assign(globalThis, api);
})();
