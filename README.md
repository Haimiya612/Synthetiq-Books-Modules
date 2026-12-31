# Synthetiq Books Modules

An independent, unofficial source catalogue maintained by Haimiya612. It is not the official Synthetiq catalogue and is separate from Synthetiq Player modules.

Import:
```
https://raw.githubusercontent.com/Haimiya612/Synthetiq-Books-Modules/main/index.json
```

The first entry is a **Books Reader Diagnostic** with two original synthetic pages. It exists solely to verify repository import, search, details, chapter selection and image display. It contains no third-party titles or media. Native iOS acceptance remains pending.

The **3asq.online Arabic Manga** beta module uses the `pageImages` contract for search, title details, and hosted page-image URLs. It retrieves the complete chapter list through 3asq’s paginated Madara AJAX endpoint and falls back to the Books page bridge only when needed. It returns public panel URLs directly so Books can use native image loading and caching, with the Books runtime’s 16 MiB response ceiling for higher-resolution pages. Its content classification remains `unknown` because the provider catalogue can vary.

The **Kawaii Manga Arabic** beta module uses the provider's catalog API for search, discovery, title details and chapters. It opens the provider's reader through the Books page bridge, waits for the chapter image elements, and includes the reader-page referrer with every signed image request.

The **MeshManga Arabic** beta module connects to MeshManga's Swat Manga catalogue API for search, discovery, title details and paginated chapters. It resolves page images from each chapter's public API record.

The **MangaTime Arabic Manga** beta module uses MangaTime's public tRPC catalogue for visual-title search, homepage discovery, and an **All Mangas** feed paged across the provider's manga, manhwa, manhua, webtoon and comic catalogue. It retrieves the complete chapter list and ordered panel URLs directly; the module validates current and legacy chapter asset routes and requests MangaTime's 1080-pixel WebP variant for faster native loading. Locked premium chapters are excluded.

New authorized sources use the loose-file Books contract (manifest, JavaScript entry, PNG icon and matching SHA-256 descriptors). No module ZIPs or credentials belong in the catalogue. Review source permissions before listing third-party integrations.

Run `node --test tests/*.test.mjs` to validate the catalogue, diagnostic module and mocked provider flows offline. No CI or paid build is required.

Reference: [official repository format](https://github.com/Synthetiq-HQ/synthetiq-manga-sources/blob/main/docs/FORMAT.md).

## Candidate preflight

Unzip a candidate privately and run `node scripts/validate.mjs /path/to/its/repository`.
Exit 0 means the structural checks passed; exit 1 indicates an error; exit 2
indicates a review warning. Candidate scripts are compiled for syntax, never
executed by the validator. Network behavior, provider authorization and actual
device reading require separate verification.
