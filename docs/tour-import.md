# Importing tours in bulk

Adding trips one at a time is slow. The scraper reads tour pages from another
operator, turns them into LinkUps adventures, and drops the whole batch into the
admin panel as **drafts** so you only edit and publish.

## 1. Scrape the tours

On the server (or your machine) from the repository root:

```bash
node scripts/scrape-tours.mjs https://example.com/tours/3-day-maasai-mara
node scripts/scrape-tours.mjs --file urls.txt --out tours-import.json
```

Put one tour page URL per line in `urls.txt`. Useful flags:

| Flag | What it does |
| --- | --- |
| `--file <path>` | Read one tour URL per line. |
| `--out <path>` | Output file (default `tours-import.json`). |
| `--category <name>` | Force a category (`Safari`, `Beach escape`, `Camping`, `Road trip`, `Hiking`, `Air adventure`, `Group travel`). |
| `--delay <ms>` | Pause between requests (default 1000). |
| `--no-photos` | Leave image fields empty so you can add your own photos. |
| `--help` | Show all options. |

The scraper uses only Node 18+ built-ins (no install step). It reads JSON-LD
structured data first and falls back to headings, lists, `<title>` and meta tags,
so it works on most WordPress and tour-operator sites. It prints a `review:`
line per tour when something (price, itinerary, inclusions) could not be found.

Output looks like this and is already shaped for the importer:

```json
[
  {
    "title": "3-Day Maasai Mara Safari",
    "slug": "3-day-maasai-mara-safari",
    "category": "Safari",
    "durationDays": 3,
    "durationNights": 2,
    "price": 0,
    "priceUsd": 420,
    "destinationName": "Maasai Mara",
    "highlights": ["..."],
    "itinerary": [{ "day": "Day 1", "title": "Nairobi to the Mara", "details": ["..."] }],
    "included": ["..."],
    "excluded": ["..."],
    "isPublished": false,
    "sourceUrl": "https://example.com/tours/3-day-maasai-mara"
  }
]
```

`sourceUrl` and `destinationName` are only used to report back during import —
they are not saved on the tour.

## 2. Import them

1. Sign in to the admin panel.
2. Open **Import tours** in the sidebar.
3. Load `tours-import.json` (or paste the JSON).
4. Choose what happens when a slug already exists: **skip** or **overwrite**.
5. Import. The result list shows created, updated, skipped and invalid tours,
   with the reason for anything rejected.

The scraper sets `isPublished: false` on every tour, so imports stay drafts and
nothing appears on the website until you publish it. If a file you supply says
`isPublished: true`, that tour goes live straight away and the import result
warns you about it.

## 3. Edit and publish

Open **Adventures**, click **Edit** on an imported tour, and replace the copy,
prices, itinerary and photos with your own. Then tick **Published on website**.

## Notes

- Limits per import: 300 tours, 2 MB of JSON. A larger body is rejected with
  HTTP 413 and a message asking you to split the import; invalid JSON is a 400.
- A tour needs `title`, `slug`, `category`, `durationDays`, `durationNights`,
  `price` and `isPublished`. Everything else is optional.
- Slugs must be lowercase words joined by hyphens (`3-day-maasai-mara-safari`).
  Two tours from different sites often share a title, so the scraper adds `-2`,
  `-3` when a batch repeats one.
- `price` is the resident rate in KES; `priceUsd` is the non-resident rate.
  Leave `price` at `0` when the rate is confirmed by enquiry.
- `destinationName` is matched against existing destinations by name or slug.
  If nothing matches, the tour is saved without one and the import result says so.
- Scraped copy is a starting point. Rewrite it in your own voice and use your own
  photos before publishing.

## API

`POST /api/admin/adventures/bulk` (admin session cookie required)

```json
{
  "items": [ { "title": "...", "slug": "...", "category": "Safari", "durationDays": 3, "durationNights": 2, "price": 0, "isPublished": false } ],
  "onDuplicate": "skip"
}
```

Returns `{ total, created, updated, skipped, invalid, items: [...] }` where each
item carries its `status`, `id` (when saved), `error` or `warnings`.
