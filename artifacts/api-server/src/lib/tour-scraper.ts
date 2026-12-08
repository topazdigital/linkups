/**
 * Server-side tour scraper.
 *
 * Turns a tour page (or an operator's tours listing page) into LinkUps
 * adventure drafts. Node built-ins only: no browser, no dependencies.
 */

const USER_AGENT =
  "Mozilla/5.0 (compatible; LinkUpsTourImporter/1.0; +https://linkupsadventures.co.ke)";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 4_000_000;
const MAX_URLS_PER_REQUEST = 10;
const MAX_DISCOVERED_LINKS = 24;
const CONCURRENCY = 3;

const MAX_DESCRIPTION = 8000;
const MAX_HIGHLIGHTS = 20;
const MAX_LIST_ITEMS = 50;
const MAX_GALLERY = 8;
const MAX_ITINERARY_DAYS = 90;
const MAX_DETAILS_PER_DAY = 12;

// Headings that end the day-by-day plan on most operator pages.
const ITINERARY_STOP =
  /\b(includ\w*|exclud\w*|pric\w*|rates?|bookings?|accommodation\w*|faqs?|review\w*|related|contact\w*|enquir\w*|gallery|terms|payments?|deposit\w*|what to bring|why book|you may also|similar trips?|cancellation\w*)\b/i;

const DESTINATION_NAMES = [
  "Maasai Mara",
  "Masai Mara",
  "Amboseli",
  "Tsavo East",
  "Tsavo West",
  "Lake Nakuru",
  "Lake Naivasha",
  "Samburu",
  "Shaba",
  "Buffalo Springs",
  "Mount Kenya",
  "Aberdare",
  "Diani",
  "Watamu",
  "Malindi",
  "Mombasa",
  "Lamu",
  "Kilifi",
  "Zanzibar",
  "Ngorongoro",
  "Serengeti",
  "Nairobi",
];

const CATEGORY_RULES: { category: string; pattern: RegExp }[] = [
  {
    category: "Safari",
    pattern:
      /\b(safari|game ?drive|wildlife|big five|maasai mara|masai mara|amboseli|tsavo|nakuru|samburu|national (park|reserve)|wildebeest)\b/i,
  },
  {
    category: "Beach escape",
    pattern:
      /\b(beach(es)?|coast(al)?|island|snorkel\w*|dhow|zanzibar|lamu|watamu|diani|malindi|kilifi)\b/i,
  },
  {
    category: "Air adventure",
    pattern: /\b(balloon|scenic flight|helicopter|sky ?div\w*|microlight|fly[- ]?in)\b/i,
  },
  {
    category: "Camping",
    pattern: /\b(camping|campsite|budget camp|public camp)\b/i,
  },
  {
    category: "Road trip",
    pattern: /\b(road ?trip|self ?drive|overland)\b/i,
  },
  {
    category: "Hiking",
    pattern: /\b(hik(e|ing)|trek\w*|kilimanjaro|summit|aberdare)\b/i,
  },
  {
    category: "Group travel",
    pattern: /\b(group (tour|travel|departure)|join a group|group joining)\b/i,
  },
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "\u2019",
  lsquo: "\u2018",
  ldquo: "\u201c",
  rdquo: "\u201d",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  pound: "\u00a3",
  euro: "\u20ac",
  middot: "\u00b7",
  bull: "\u2022",
};

export interface TourItineraryDay {
  day: string;
  title: string;
  details: string[];
}

export interface ScrapedTour {
  title: string;
  slug: string;
  category: string;
  durationDays: number;
  durationNights: number;
  price: number;
  priceUsd: number | null;
  pricingNote: string;
  description: string;
  tagline: string;
  accommodation: string;
  destinationName: string;
  highlights: string[];
  itinerary: TourItineraryDay[];
  included: string[];
  excluded: string[];
  optionalActivities: string[];
  idealFor: string[];
  heroImageUrl: string;
  galleryImageUrls: string[];
  isFeatured: boolean;
  isPublished: boolean;
  sourceUrl: string;
}

export interface ScrapePageResult {
  url: string;
  ok: boolean;
  tours: number;
  error?: string;
  notes?: string[];
}

export interface ScrapeResult {
  tours: ScrapedTour[];
  pages: ScrapePageResult[];
}

export interface ScrapeOptions {
  category?: string;
  photos?: boolean;
  /** Follow tour links on a listing page (on by default). */
  discover?: boolean;
  /** Stop after this many tours from one URL. */
  maxTours?: number;
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

function codePointToString(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      codePointToString(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      codePointToString(Number(dec)),
    )
    .replace(/&([a-z][a-z0-9]*);/gi, (match, name: string) => {
      return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trim()}\u2026` : value;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (slug || "imported-tour").slice(0, 180);
}

function parseAmount(value: unknown): number {
  const cleaned = String(value).replace(/[^\d.]/g, "");
  const amount = Number(cleaned);
  return Number.isFinite(amount) ? amount : 0;
}

/** Collapses a page into one text line per block, keeping @@H@@/@@LI@@ markers. */
function toTextLines(html: string): string[] {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, _level, inner: string) => {
      return `\n@@H@@${stripTags(inner)}\n`;
    })
    .replace(/<li[^>]*>/gi, "\n@@LI@@")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(
      /<\/(p|div|section|article|header|footer|tr|td|ul|ol|table|dd|dt|blockquote|figure)>/gi,
      "\n",
    )
    .replace(/<[^>]*>/g, " ");

  return decodeEntities(cleaned)
    .split("\n")
    .map((line) => line.replace(/[\t\u00a0 ]+/g, " ").trim())
    .filter(Boolean);
}

interface Section {
  heading: string;
  items: string[];
}

function readSections(lines: string[]): Section[] {
  const sections: Section[] = [{ heading: "", items: [] }];
  for (const line of lines) {
    const heading = line.match(/^@@H@@\s*(.+)$/);
    if (heading) {
      sections.push({ heading: heading[1].trim(), items: [] });
      continue;
    }
    const current = sections[sections.length - 1];
    current.items.push(
      line.startsWith("@@LI@@") ? line.slice("@@LI@@".length).trim() : line,
    );
  }
  return sections;
}

function metaContent(html: string, names: string[]): string {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = tag
      .match(/(?:property|name)=["']([^"']+)["']/i)?.[1]
      ?.toLowerCase();
    if (!key || !names.includes(key)) continue;
    const content = tag.match(/content=["']([\s\S]*?)["']/i)?.[1];
    if (content?.trim()) return decodeEntities(content).trim();
  }
  return "";
}

function absoluteUrl(src: string, base: string): string {
  if (!src) return "";
  const value = src.trim();
  if (!value || value.startsWith("data:") || value.startsWith("javascript:")) {
    return "";
  }
  try {
    return new URL(value, base).toString();
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Structured data (JSON-LD) helpers
// ---------------------------------------------------------------------------

type JsonLdNode = Record<string, unknown>;

function collectNodes(value: unknown, nodes: JsonLdNode[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectNodes(entry, nodes);
    return;
  }
  if (!value || typeof value !== "object") return;
  const node = value as JsonLdNode;
  nodes.push(node);
  for (const key of [
    "@graph",
    "mainEntity",
    "itemListElement",
    "item",
    "hasPart",
    "offers",
    "itinerary",
    "subjectOf",
  ]) {
    if (key in node) collectNodes(node[key], nodes);
  }
}

function jsonLdNodes(html: string): JsonLdNode[] {
  const nodes: JsonLdNode[] = [];
  const pattern =
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const raw = match[1].replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, "").trim();
    if (!raw) continue;
    try {
      collectNodes(JSON.parse(raw), nodes);
    } catch {
      // A malformed block on the page should not stop the import.
    }
  }
  return nodes;
}

const TOUR_TYPES = [
  "product",
  "touristtrip",
  "trip",
  "tour",
  "travelaction",
  "service",
  "offer",
];

function typeScore(node: JsonLdNode): number {
  const types = [node["@type"]]
    .flat()
    .filter((type): type is string => typeof type === "string")
    .map((type) => type.toLowerCase());
  return types.reduce(
    (score, type) => score + (TOUR_TYPES.includes(type) ? 2 : 0),
    0,
  );
}

function pickTourNode(nodes: JsonLdNode[]): JsonLdNode | null {
  const candidates = nodes.filter(
    (node) =>
      typeof node.name === "string" &&
      node.name.trim().length > 3 &&
      !String(node["@type"] ?? "")
        .toLowerCase()
        .includes("breadcrumb"),
  );
  if (candidates.length === 0) return null;
  return candidates
    .map((node) => ({
      node,
      score:
        typeScore(node) + (node.offers ? 2 : 0) + (node.description ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score)[0].node;
}

function firstOffer(node: JsonLdNode | null): JsonLdNode | null {
  const offers = [node?.offers]
    .flat()
    .filter((offer): offer is JsonLdNode => Boolean(offer) && typeof offer === "object");
  const direct = offers.find(
    (offer) => offer.price != null || offer.lowPrice != null,
  );
  if (direct) return direct;
  const nested = offers
    .flatMap((offer) => [offer.offers].flat())
    .filter((offer): offer is JsonLdNode => Boolean(offer) && typeof offer === "object");
  return (
    nested.find((offer) => offer.price != null || offer.lowPrice != null) ??
    null
  );
}

function jsonLdImages(node: JsonLdNode | null): string[] {
  const raw = [node?.image, node?.photo, node?.thumbnailUrl]
    .flat()
    .filter(Boolean);
  return raw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      const record = entry as JsonLdNode;
      return (record?.url ?? record?.contentUrl ?? "") as string;
    })
    .filter(
      (entry): entry is string =>
        typeof entry === "string" && entry.trim().length > 0,
    );
}

function jsonLdItinerary(
  node: JsonLdNode | null,
): { name: string; description: string }[] {
  const raw = [node?.itinerary].flat().filter(Boolean);
  const days: { name: string; description: string }[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      days.push({ name: "", description: entry });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as JsonLdNode;
    const elements = [record.itemListElement, record.steps]
      .flat()
      .filter(Boolean);
    if (elements.length > 0) {
      for (const element of elements) {
        const item =
          (element as JsonLdNode)?.item ?? (element as JsonLdNode);
        if (item && typeof item === "object") {
          const itemRecord = item as JsonLdNode;
          days.push({
            name: String(itemRecord.name ?? ""),
            description: String(
              itemRecord.description ?? itemRecord.text ?? "",
            ),
          });
        } else if (typeof item === "string") {
          days.push({ name: "", description: item });
        }
      }
      continue;
    }
    days.push({
      name: String(record.name ?? ""),
      description: String(record.description ?? record.text ?? ""),
    });
  }
  return days;
}

// ---------------------------------------------------------------------------
// Field extraction
// ---------------------------------------------------------------------------

function readImages(html: string, base: string, jsonLd: string[]): string[] {
  const found = [
    metaContent(html, ["og:image", "og:image:url", "twitter:image"]),
    ...jsonLd,
  ];
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const src =
      tag.match(/\bdata-src=["']([^"']+)["']/i)?.[1] ??
      tag.match(/\bsrc=["']([^"']+)["']/i)?.[1] ??
      tag.match(/\bsrcset=["']([^"'\s,]+)/i)?.[1];
    if (src) found.push(src);
  }

  const skip =
    /(logo|icon|avatar|sprite|placeholder|favicon|payment|badge|pixel|spinner|arrow)/i;
  const seen = new Set<string>();
  const images: string[] = [];
  for (const entry of found) {
    const url = absoluteUrl(entry, base);
    if (!url || skip.test(url) || seen.has(url)) continue;
    if (/\.(svg|gif)(\?|$)/i.test(url)) continue;
    seen.add(url);
    images.push(url);
    if (images.length >= MAX_GALLERY + 1) break;
  }
  return images;
}

function sectionMatch(
  sections: Section[],
  pattern: RegExp,
  reject?: RegExp,
): Section[] {
  return sections.filter(
    (section) =>
      pattern.test(section.heading) &&
      !(reject && reject.test(section.heading)),
  );
}

function listFromSections(
  sections: Section[],
  pattern: RegExp,
  { reject, max = MAX_LIST_ITEMS }: { reject?: RegExp; max?: number } = {},
): string[] {
  const matched = sectionMatch(sections, pattern, reject);
  const items: string[] = [];
  for (const section of matched) {
    for (const item of section.items) {
      const value = item.replace(/^[-•*\u2022]\s*/, "").trim();
      if (value.length < 3 || value.length > 300) continue;
      if (
        /^(read more|book now|enquire|share|home|menu|next|previous)$/i.test(
          value,
        )
      ) {
        continue;
      }
      if (!items.includes(value)) items.push(value);
      if (items.length >= max) return items;
    }
  }
  return items;
}

function readItinerary(lines: string[]): TourItineraryDay[] {
  // Work from the flattened lines (not per-heading sections): day plans are
  // often h3 headings, which would otherwise sit in their own section.
  const entries = lines
    .map((line) => ({
      heading: line.startsWith("@@H@@"),
      text: line
        .replace(/^@@(?:H|LI)@@\s*/, "")
        .replace(/^[-•*\u2022]\s*/, "")
        .trim(),
    }))
    .filter((entry) => entry.text.length > 0);

  const start = entries.findIndex(
    (entry) =>
      entry.heading &&
      /\b(itinerary|day[- ]by[- ]day|program(me)?|safari schedule)\b/i.test(
        entry.text,
      ),
  );
  let region = entries;
  if (start >= 0) {
    const stop = entries.findIndex(
      (entry, index) =>
        index > start && entry.heading && ITINERARY_STOP.test(entry.text),
    );
    region = entries.slice(start + 1, stop > start ? stop : entries.length);
  }

  const days: TourItineraryDay[] = [];
  let current: TourItineraryDay | null = null;
  for (const entry of region) {
    const value = entry.text;
    const dayHeading = value.match(
      /^(?:\d{1,2}\.\s*)?day\s*(\d{1,2})\b\s*[:\-–—.]?\s*(.*)$/i,
    );
    if (dayHeading) {
      current = {
        day: `Day ${Number(dayHeading[1])}`,
        title: truncate(dayHeading[2].trim(), 160),
        details: [],
      };
      days.push(current);
      if (days.length >= MAX_ITINERARY_DAYS) break;
      continue;
    }
    if (!current) {
      // Some pages start the plan with the title, then the first "Day 1" line.
      if (entry.heading || value.length < 40) continue;
      current = { day: "Day 1", title: truncate(value, 160), details: [] };
      days.push(current);
      continue;
    }
    // Section labels such as "Included" or "Price" are often plain bold text.
    if (value.length <= 45 && ITINERARY_STOP.test(value)) break;
    if (!current.title && current.details.length === 0 && value.length <= 160) {
      current.title = truncate(value, 160);
      continue;
    }
    if (value.length >= 3 && current.details.length < MAX_DETAILS_PER_DAY) {
      current.details.push(truncate(value, 300));
    }
  }

  return days.filter((day) => day.title || day.details.length > 0);
}

function readDuration(
  text: string,
  isoDuration: string,
): { durationDays: number; durationNights: number } {
  let days = 0;
  let nights = 0;

  const compact = text.match(/(\d{1,2})\s*d\s*\/\s*(\d{1,2})\s*n\b/i);
  if (compact) {
    days = Number(compact[1]);
    nights = Number(compact[2]);
  }
  if (!days) {
    const withNights = text.match(
      /(\d{1,2})\s*days?\b[^\n]{0,30}?(\d{1,2})\s*nights?/i,
    );
    if (withNights) {
      days = Number(withNights[1]);
      nights = Number(withNights[2]);
    }
  }
  if (!days) {
    const daysOnly = text.match(/(\d{1,2})\s*days?\b/i);
    if (daysOnly) days = Number(daysOnly[1]);
  }
  // A stray "1 night" in the page copy must not override an 18-day trip.
  if (!nights && days === 0) {
    const nightsOnly = text.match(/(\d{1,2})\s*nights?\b/i);
    if (nightsOnly) nights = Number(nightsOnly[1]);
  }
  if (!days && isoDuration) {
    const iso = isoDuration.match(/P(\d+)D/i);
    if (iso) days = Number(iso[1]);
  }

  if (!days) days = nights > 0 ? nights + 1 : 1;
  if (!nights && days > 1) nights = days - 1;

  return {
    durationDays: clamp(days, 1, 90),
    durationNights: clamp(nights, 0, 90),
  };
}

function readPrices(
  text: string,
  offer: JsonLdNode | null,
): { price: number; priceUsd: number } {
  let price = 0;
  let priceUsd = 0;

  const offerPrice = offer?.price ?? offer?.lowPrice;
  const currency = String(offer?.priceCurrency ?? "").toUpperCase();
  if (offerPrice != null) {
    const amount = parseAmount(offerPrice);
    if (currency === "USD" || currency === "US$") priceUsd = amount;
    else if (currency === "KES" || currency === "KSH") price = amount;
    else if (amount >= 200) priceUsd = amount;
    else price = amount;
  }

  if (!price) {
    const kes = text.match(/(?:KES|KShs?|Ksh\.?)\s*([\d,]{3,})/i);
    if (kes) price = parseAmount(kes[1]);
  }
  if (!priceUsd) {
    const usd =
      text.match(/(?:US\$|USD|US\s?\$)\s*([\d,]{3,})/i) ??
      text.match(/\$\s?([\d,]{3,})/);
    if (usd) priceUsd = parseAmount(usd[1]);
  }

  return { price, priceUsd };
}

function detectDestination(text: string): string {
  for (const name of DESTINATION_NAMES) {
    const pattern = new RegExp(
      `\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      "i",
    );
    if (pattern.test(text)) {
      return name === "Masai Mara" ? "Maasai Mara" : name;
    }
  }
  return "";
}

function countMatches(text: string, pattern: RegExp): number {
  if (!text) return 0;
  const matches = text.match(new RegExp(pattern.source, "gi"));
  return matches ? matches.length : 0;
}

function detectCategory(
  {
    title,
    description,
    body,
  }: { title: string; description: string; body: string },
  fallback?: string,
): string {
  if (fallback) return fallback;
  let best = { category: "Safari", score: 0 };
  for (const rule of CATEGORY_RULES) {
    // A word in the title says much more than one in the footer navigation.
    const score =
      countMatches(title, rule.pattern) * 3 +
      countMatches(description, rule.pattern) * 2 +
      Math.min(countMatches(body, rule.pattern), 4);
    if (score > best.score) best = { category: rule.category, score };
  }
  return best.category;
}

function cleanTitle(value: string, siteName: string): string {
  let title = decodeEntities(value).replace(/\s+/g, " ").trim();
  if (siteName) {
    const suffix = new RegExp(
      `\\s*[|\\-–—·]\\s*${siteName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`,
      "i",
    );
    title = title.replace(suffix, "").trim();
  }
  // "3-Day Mara Safari | Book your trip with Acme Tours" -> keep the trip name.
  const parts = title.split(/\s*[|•]\s*|\s+[–—]\s+/).filter(Boolean);
  if (parts.length > 1 && parts[0].trim().length >= 12) title = parts[0].trim();
  return truncate(title || "Imported tour", 180);
}

// ---------------------------------------------------------------------------
// Page -> tour
// ---------------------------------------------------------------------------

export function extractTour(
  html: string,
  url: string,
  options: ScrapeOptions,
): { tour: ScrapedTour; notes: string[] } {
  const base = url;
  const lines = toTextLines(html);
  const sections = readSections(lines);
  const nodes = jsonLdNodes(html);
  const node = pickTourNode(nodes);
  const offer = firstOffer(node);
  const siteName = metaContent(html, ["og:site_name", "application-name"]);

  const plainText = lines
    .filter((line) => !line.startsWith("@@H@@"))
    .map((line) => line.replace(/^@@\w+@@/, ""))
    .join("\n");

  const rawTitle =
    (typeof node?.name === "string" ? node.name : "") ||
    metaContent(html, ["og:title", "twitter:title"]) ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ||
    "";
  const title = cleanTitle(String(rawTitle), siteName);

  const descriptionSource =
    (typeof node?.description === "string" && node.description) ||
    metaContent(html, ["og:description", "description", "twitter:description"]) ||
    sections
      .find((section) =>
        /about|overview|introduction|experience/i.test(section.heading),
      )
      ?.items.join(" ") ||
    "";
  const description = truncate(
    stripTags(descriptionSource).replace(/\s+/g, " ").trim(),
    MAX_DESCRIPTION,
  );

  const { durationDays, durationNights } = readDuration(
    plainText,
    typeof node?.duration === "string" ? node.duration : "",
  );
  const { price, priceUsd } = readPrices(plainText, offer);

  const highlights = listFromSections(
    sections,
    /\b(highlights?|at a glance|trip summary)\b/i,
    { max: MAX_HIGHLIGHTS },
  );
  const included = listFromSections(
    sections,
    /\b(included|inclusions?|package includes|price includes|cost includes)\b/i,
    { reject: /not included|excluded|excludes/i },
  );
  const excluded = listFromSections(
    sections,
    /\b(excluded|exclusions?|not included|price excludes|does not include)\b/i,
  );
  const optionalActivities = listFromSections(
    sections,
    /\b(optional|extras?|add-?ons?)\b/i,
    { max: 20 },
  );
  const idealFor = listFromSections(
    sections,
    /\b(ideal for|perfect for|who (?:is )?this|suitable for)\b/i,
    { max: 20 },
  );
  const accommodation =
    sections
      .find((section) =>
        /\b(accommodation|where you(?:'|’)ll stay|lodges?|hotels?)\b/i.test(
          section.heading,
        ),
      )
      ?.items.find((item) => item.length > 3 && item.length <= 500) ?? "";

  const itinerary = readItinerary(lines);
  const images = readImages(html, base, jsonLdImages(node));
  const photos = options.photos !== false;
  const heroImageUrl = photos ? (images[0] ?? "") : "";
  const galleryImageUrls = photos ? images.slice(1, MAX_GALLERY + 1) : [];

  const destinationName = detectDestination(
    `${title}\n${description}\n${plainText}`,
  );
  const category = detectCategory(
    { title, description, body: plainText },
    options.category,
  );

  const notes: string[] = [];
  if (!price && !priceUsd) notes.push("no price found");
  if (itinerary.length === 0) notes.push("no day-by-day itinerary found");
  if (included.length === 0) notes.push("no inclusions found");

  return {
    tour: {
      title,
      slug: slugify(title),
      category,
      durationDays,
      durationNights,
      price,
      priceUsd: priceUsd || null,
      pricingNote:
        notes.length > 0
          ? `Imported draft — ${notes.join("; ")}. Confirm before publishing.`
          : "Imported draft. Confirm prices before publishing.",
      description,
      tagline: "",
      accommodation: truncate(accommodation, 500),
      destinationName,
      highlights,
      itinerary,
      included,
      excluded,
      optionalActivities,
      idealFor,
      heroImageUrl,
      galleryImageUrls,
      isFeatured: false,
      isPublished: false,
      sourceUrl: url,
    },
    notes,
  };
}

// ---------------------------------------------------------------------------
// Listing pages: find the tour links on an operator's index page
// ---------------------------------------------------------------------------

// A link is only a tour candidate when it says how long the trip is, carries a
// price, ends in a trip code, or lives on a tour-ish path with a real label.
const DAY_OR_PRICE =
  /\b\d{1,2}\s*[- ]?\s*(?:days?|nights?|d\s*\/\s*\d+\s*n)\b|\b(?:KES|KSh|USD|US\$|\$)\s?[\d,]{3,}/i;
const LINK_HREF =
  /(tour|trip|safari|adventure|package|excursion|itinerar|holiday|getaway)/i;
const TRIP_CODE = /-\d{4,}(?:\/|$)/;
// Site machinery that is never a tour, whatever its label says.
const LINK_SKIP =
  /(^|[/_-])(tag|tags|category|categories|about|contact|blog|news|faq|faqs|terms|privacy|policy|cart|checkout|booking|feedback|login|register|account|search|wishlist|feed|sitemap|gallery|reviews?|tripnotes?|trip-notes|enquir\w*|destinations?|styles?|deals?|offers?|activities|inspiration)([/_-]|$)/i;

function pathSegments(pathname: string): string[] {
  const segments = pathname.split("/").filter(Boolean);
  // Drop a leading locale such as /en or /en-gb.
  if (segments.length > 1 && /^[a-z]{2}(-[a-z]{2})?$/i.test(segments[0])) {
    segments.shift();
  }
  return segments;
}

export function findTourLinks(html: string, base: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const baseUrl = new URL(base);

  for (const anchor of html.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? []) {
    const href = anchor.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    const url = absoluteUrl(href, base);
    if (!url) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.host !== baseUrl.host) continue;

    const segments = pathSegments(parsed.pathname);
    // A single segment is a section of the site, not a tour.
    if (segments.length < 2) continue;
    if (LINK_SKIP.test(parsed.pathname)) continue;

    const text = stripTags(anchor);
    const tourish =
      DAY_OR_PRICE.test(text) ||
      TRIP_CODE.test(parsed.pathname) ||
      (LINK_HREF.test(parsed.pathname) && text.length >= 12);
    if (!tourish) continue;

    const key = `${parsed.host}${parsed.pathname}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(`${parsed.origin}${parsed.pathname}`);
    if (found.length >= MAX_DISCOVERED_LINKS) break;
  }

  return found;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

function assertFetchableUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("That is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https pages can be scanned.");
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "[::1]"
  ) {
    throw new Error("That address is not reachable from the server.");
  }
  return url;
}

async function fetchPage(url: string): Promise<string> {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "en-KE,en;q=0.9",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`That page answered HTTP ${response.status}.`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("html")) {
    throw new Error("That link is not an HTML page.");
  }
  const text = await response.text();
  return text.length > MAX_PAGE_BYTES ? text.slice(0, MAX_PAGE_BYTES) : text;
}

interface ProbedPage {
  url: string;
  html?: string;
  error?: string;
}

async function probe(url: string): Promise<ProbedPage> {
  try {
    return { url, html: await fetchPage(url) };
  } catch (error) {
    return {
      url,
      error:
        error instanceof Error
          ? error.message
          : "That page could not be opened.",
    };
  }
}

function uniqueSlug(base: string, used: Set<string>): string {
  let slug = base;
  let suffix = 2;
  while (used.has(slug)) {
    const candidate = `${base}-${suffix}`;
    slug = candidate.length > 180 ? `${base.slice(0, 170)}-${suffix}` : candidate;
    suffix += 1;
  }
  used.add(slug);
  return slug;
}

async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await run(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * A page only counts as a tour when it has a real title plus a price, a
 * day-by-day plan, or a believable duration and description. Navigation pages
 * and "read more" links fail this.
 */
function isPlausibleTour(tour: ScrapedTour): boolean {
  if (tour.title.trim().length < 6) return false;
  if (tour.title.trim().length > 120) return false;
  return (
    tour.price > 0 ||
    (tour.priceUsd ?? 0) > 0 ||
    tour.itinerary.length >= 2 ||
    (tour.durationDays >= 2 && tour.description.length >= 120)
  );
}

type NestedResult =
  | { url: string; tour: ScrapedTour; notes: string[] }
  | { url: string; error: string };

/**
 * Scrapes every URL. A listing page (one that links to several tours) is
 * expanded into those tours, so one operator index can fill the catalogue.
 */
export async function scrapeTours(
  urls: string[],
  options: ScrapeOptions = {},
): Promise<ScrapeResult> {
  const targets = [...new Set(urls.map((url) => url.trim()).filter(Boolean))];
  if (targets.length === 0) {
    throw new Error("Add at least one page to scan.");
  }
  if (targets.length > MAX_URLS_PER_REQUEST) {
    throw new Error(`Scan ${MAX_URLS_PER_REQUEST} pages or fewer at a time.`);
  }

  const checked = targets.map((url) => assertFetchableUrl(url).toString());
  const discover = options.discover !== false;
  const used = new Set<string>();
  const tours: ScrapedTour[] = [];
  const pages: ScrapePageResult[] = [];

  const scanOne = async (url: string): Promise<void> => {
    const page = await probe(url);
    if (!page.html) {
      pages.push({ url, ok: false, tours: 0, error: page.error });
      return;
    }

    const own = extractTour(page.html, url, options);
    const links = discover ? findTourLinks(page.html, url) : [];

    let nested: { url: string; tour: ScrapedTour; notes: string[] }[] = [];
    if (links.length >= 2) {
      const results = await mapWithLimit<string, NestedResult>(
        links.slice(0, options.maxTours ?? MAX_DISCOVERED_LINKS),
        CONCURRENCY,
        async (link) => {
          const nestedPage = await probe(link);
          if (!nestedPage.html) {
            return { url: link, error: nestedPage.error ?? "Unreachable." };
          }
          const extracted = extractTour(nestedPage.html, link, options);
          return { url: link, tour: extracted.tour, notes: extracted.notes };
        },
      );
      nested = results
        .filter(
          (entry): entry is { url: string; tour: ScrapedTour; notes: string[] } =>
            "tour" in entry && isPlausibleTour(entry.tour),
        )
        .map((entry) => entry);
    }

    if (nested.length >= 2) {
      for (const entry of nested) {
        entry.tour.slug = uniqueSlug(entry.tour.slug, used);
        tours.push(entry.tour);
        pages.push({
          url: entry.url,
          ok: true,
          tours: 1,
          notes: entry.notes.length > 0 ? entry.notes : undefined,
        });
      }
      pages.push({
        url,
        ok: true,
        tours: nested.length,
        notes: [`Listing page: followed ${links.length} tour links.`],
      });
      return;
    }

    if (isPlausibleTour(own.tour)) {
      own.tour.slug = uniqueSlug(own.tour.slug, used);
      tours.push(own.tour);
      pages.push({
        url,
        ok: true,
        tours: 1,
        notes: own.notes.length > 0 ? own.notes : undefined,
      });
      return;
    }

    if (nested.length === 1) {
      nested[0].tour.slug = uniqueSlug(nested[0].tour.slug, used);
      tours.push(nested[0].tour);
      pages.push({
        url: nested[0].url,
        ok: true,
        tours: 1,
        notes: nested[0].notes.length > 0 ? nested[0].notes : undefined,
      });
      return;
    }

    pages.push({
      url,
      ok: false,
      tours: 0,
      error:
        "No tour details were found on that page. Open a single tour and scan its own address.",
    });
  };

  await mapWithLimit(checked, 2, scanOne);

  return { tours, pages };
}

// ---------------------------------------------------------------------------
// Kenyan operators
// ---------------------------------------------------------------------------

export interface TourSource {
  name: string;
  url: string;
}

/**
 * Kenyan safari pages that our server can read. Each is a tours listing, so one
 * entry yields several trips. Sites that answer 403/Cloudflare are left out on
 * purpose - they used to fill the report with failures.
 */
export const KENYAN_TOUR_SOURCES: TourSource[] = [
  { name: "Intrepid Kenya", url: "https://www.intrepidtravel.com/en/kenya" },
  {
    name: "Exodus Kenya",
    url: "https://www.exodus.co.uk/destinations/africa-holidays/kenya-holidays",
  },
  {
    name: "Rhino Africa Kenya",
    url: "https://www.rhinoafrica.com/en/destinations/kenya/21683",
  },
  {
    name: "G Adventures Kenya",
    url: "https://www.gadventures.com/destinations/africa/kenya-tours/",
  },
  { name: "Travel Butlers Kenya", url: "https://www.travelbutlers.com/kenya/" },
  { name: "Gamewatchers Safaris", url: "https://gametrackersafaris.com/" },
];

const KENYA_PLACES =
  /\b(kenya|kenyan|maasai mara|masai mara|amboseli|tsavo|naivasha|nakuru|samburu|shaba|diani|watamu|mombasa|lamu|malindi|kilifi|laikipia|aberdare|mount kenya|hell'?s gate|kisumu|nairobi)\b/gi;

/** Destinations that sit in Kenya, used to accept a trip on its destination alone. */
const KENYAN_DESTINATIONS = new Set([
  "maasai mara",
  "amboseli",
  "tsavo east",
  "tsavo west",
  "lake nakuru",
  "lake naivasha",
  "samburu",
  "shaba",
  "buffalo springs",
  "mount kenya",
  "aberdare",
  "diani",
  "watamu",
  "malindi",
  "mombasa",
  "lamu",
  "kilifi",
  "nairobi",
]);

function kenyanPlaceCount(text: string): number {
  const matches = text.match(KENYA_PLACES) ?? [];
  return new Set(matches.map((match) => match.toLowerCase())).size;
}

const KENYAN_TITLE =
  /\b(kenya|kenyan|maasai mara|masai mara|amboseli|tsavo|naivasha|nakuru|samburu|shaba|diani|watamu|mombasa|lamu|malindi|kilifi|laikipia|aberdare|mount kenya|nairobi)\b/i;

const OTHER_COUNTRIES =
  /\b(tanzania|zanzibar|serengeti|ngorongoro|arusha|uganda|rwanda|south africa|cape town|kruger|botswana|zambia|zimbabwe|namibia|congo|madagascar|mauritius|malawi|mozambique|ethiopia|egypt|morocco|seychelles|victoria falls)\b/gi;

/**
 * Keeps the catalogue Kenyan. The trip name has to name Kenya or one of its
 * parks, towns or beaches; a page that only mentions Kenya in passing is
 * accepted solely when nothing else points at another country.
 */
export function isKenyanTour(tour: ScrapedTour): boolean {
  if (KENYAN_TITLE.test(tour.title)) return true;

  const copy = [
    tour.description,
    tour.destinationName,
    ...tour.highlights,
    ...tour.included,
    ...tour.itinerary.map((day) => `${day.title} ${day.details.join(" ")}`),
  ].join("\n");

  const otherCountries = new Set(
    (copy.match(OTHER_COUNTRIES) ?? []).map((match) => match.toLowerCase()),
  );
  return kenyanPlaceCount(copy) >= 2 && otherCountries.size === 0;
}

export interface SourceScanResult {
  name: string;
  url: string;
  ok: boolean;
  found: number;
  error?: string;
}

export interface KenyanScanResult {
  tours: ScrapedTour[];
  sources: SourceScanResult[];
}

const PER_SOURCE_LIMIT = 8;
const MAX_TOTAL_TOURS = 120;
const SOURCE_CONCURRENCY = 3;

/**
 * Scans the built-in Kenyan operator catalogue and returns the Kenyan tours it
 * found, de-duplicated by source page and slug.
 */
export async function scrapeKenyanTourSources(
  options: ScrapeOptions = {},
): Promise<KenyanScanResult> {
  const perSource = await mapWithLimit(
    KENYAN_TOUR_SOURCES,
    SOURCE_CONCURRENCY,
    async (source): Promise<{ source: TourSource; tours: ScrapedTour[]; error?: string }> => {
      try {
        const result = await scrapeTours([source.url], {
          ...options,
          maxTours: PER_SOURCE_LIMIT,
        });
        const failure = result.pages.find((page) => !page.ok);
        if (result.tours.length === 0) {
          return {
            source,
            tours: [],
            error: failure?.error ?? "No tours were found on that page.",
          };
        }
        return { source, tours: result.tours.filter(isKenyanTour) };
      } catch (error) {
        return {
          source,
          tours: [],
          error:
            error instanceof Error ? error.message : "That source failed.",
        };
      }
    },
  );

  const seenUrls = new Set<string>();
  const seenSlugs = new Set<string>();
  const tours: ScrapedTour[] = [];
  const sources: SourceScanResult[] = [];

  for (const entry of perSource) {
    let kept = 0;
    for (const tour of entry.tours) {
      if (tours.length >= MAX_TOTAL_TOURS) break;
      if (seenUrls.has(tour.sourceUrl) || seenSlugs.has(tour.slug)) continue;
      seenUrls.add(tour.sourceUrl);
      seenSlugs.add(tour.slug);
      tours.push(tour);
      kept += 1;
    }
    sources.push({
      name: entry.source.name,
      url: entry.source.url,
      ok: kept > 0,
      found: kept,
      error: kept === 0 ? entry.error ?? "No Kenyan tours on that page." : undefined,
    });
  }

  return { tours, sources };
}
