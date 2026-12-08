# Importing tours from other operators

Admin → **Import tours** scans tour pages from other operators and turns them
into LinkUps adventure drafts. The server does the fetching and the reading.

## One click: the Kenyan operators

Press **Scan & import Kenyan tours** and the server works through the built-in
catalogue of Kenyan operator pages, keeps the trips that are actually Kenyan,
and imports every new one as a draft (existing slugs are skipped, so pressing it
again only adds what is missing). It takes about 15 seconds and reports per
source how many tours it found.

The catalogue lives in `artifacts/api-server/src/lib/tour-scraper.ts`
(`KENYAN_TOUR_SOURCES`):

| Operator | Page |
| --- | --- |
| Intrepid Kenya | intrepidtravel.com/en/kenya |
| Exodus Kenya | exodus.co.uk/destinations/africa-holidays/kenya-holidays |
| Rhino Africa Kenya | rhinoafrica.com/en/destinations/kenya/21683 |
| G Adventures Kenya | gadventures.com/destinations/africa/kenya-tours/ |
| Travel Butlers Kenya | travelbutlers.com/kenya/ |
| Gamewatchers Safaris | gametrackersafaris.com |
| Africa Odyssey | africaodyssey.com/africa-safari |

Only sites that answer our server with real HTML are listed. A few Kenyan
operators (for example gametrackersafaris.com/safaris, kenyasafari.com and
siyabona.com) return an empty body or 403 to non-browser requests, so they are
deliberately not in the list: they would only ever produce failures.

## Manual scan: any other page

In **Pages to scan**, paste one URL per line. Both of these work:

- a single tour page, e.g. `https://operator.co.ke/tours/3-day-maasai-mara-safari`
- an operator's tours listing, e.g. `https://operator.co.ke/tours` — the page is
  followed to every tour link on it (up to 24 per listing)

Up to 10 pages per scan. Leave **Category** on *Detect automatically* to have it
guessed from the page, or pick one of your own categories to force it.

Press **Scan pages**. Each scanned URL is reported with what was found, or why
it could not be used (page returned 404, was not HTML, timed out after 15s, and
so on).

## Check what came back

The **Tour** table lists everything the scan produced: title, category, length
and the page it came from. Anything missing is called out in the notes, typically
`no price found`, `no day-by-day itinerary found` or `no inclusions found`.

## Import as drafts

Choose whether an existing slug should be **skipped** or **overwritten**, then
press **Import N tours as drafts**. Every imported tour is created with
`isPublished: false`, so nothing appears on the website until you publish it.

Imports are sent as one request (up to 300 tours / 2 MB per request). Larger
catalogues should be scanned and imported in batches.

## Edit before publishing

Open **Adventures**, pick a draft, and rewrite the copy in your own words, set
your own prices and photos, then tick **Published on website**. Scraped photos
point at the other operator's server, so replace them with your own uploads.

## What gets extracted

From JSON-LD (`Product`, `TouristTrip`, `Offer`, `TouristAttraction`) where a
page publishes it, and from headings, lists and meta tags otherwise:

| Field | Source |
| --- | --- |
| Title | JSON-LD name, `og:title`, `<title>` (site name trimmed) |
| Category | Detected from title/description/body, or forced in the form |
| Duration | "3 days 2 nights", "3D/2N", ISO-8601 `P3D` |
| Price | JSON-LD offer (KES vs USD by currency), else `KES`/`USD` text |
| Description | JSON-LD description, `og:description`, overview section |
| Highlights / Included / Excluded / Optional / Ideal for | Matching headings and their list items |
| Itinerary | "Day 1 …" through "Day n", stopping at inclusions/pricing/FAQ headings |
| Destination | Matched against your destinations by name (left empty if unknown) |
| Hero and gallery images | `og:image`, JSON-LD images, then page `<img>` tags (skipping logos and icons) |

## Notes and limits

- Only `http` and `https` pages on public hosts can be scanned; the API refuses
  loopback and private addresses.
- A page bigger than 4 MB is truncated before parsing.
- Stored HTML is not kept — only the extracted tour fields.
- If a slug already exists and you choose *Skip*, that tour is reported as
  skipped and nothing is written.
- To import JSON directly (for example a catalogue a developer prepared), open
  **Advanced: paste or load tours JSON** at the bottom of the page.
