#!/usr/bin/env node
/**
 * Turn tour pages from another operator into a LinkUps Adventures import file.
 *
 * Usage:
 *   node scripts/scrape-tours.mjs https://example.com/tours/3-day-mara
 *   node scripts/scrape-tours.mjs --file urls.txt --out tours-import.json
 *   node scripts/scrape-tours.mjs --category "Safari" --delay 1500 <url> <url>
 *
 * Results are written to tours-import.json (or --out) as a JSON array shaped
 * like the { "items": [...] } payload the admin panel's Bulk import accepts.
 * Every tour is marked isPublished: false so it lands as a draft.
 *
 * Node 18+ only: no dependencies, no browser.
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'

const USER_AGENT =
  'Mozilla/5.0 (compatible; LinkUpsTourImporter/1.0; +https://linkupsadventures.co.ke)'

const MAX_DESCRIPTION = 8000
const MAX_HIGHLIGHTS = 20
const MAX_LIST_ITEMS = 50
const MAX_GALLERY = 8
const MAX_ITINERARY_DAYS = 90
const MAX_DETAILS_PER_DAY = 12
// Headings that end the day-by-day plan on most operator pages.
const ITINERARY_STOP =
  /\b(includ\w*|exclud\w*|pric\w*|rates?|bookings?|accommodation\w*|faqs?|review\w*|related|contact\w*|enquir\w*|gallery|terms|payments?|deposit\w*|what to bring|why book|you may also|similar trips?|cancellation\w*)\b/i

const DESTINATION_NAMES = [
  'Maasai Mara',
  'Masai Mara',
  'Amboseli',
  'Tsavo East',
  'Tsavo West',
  'Lake Nakuru',
  'Lake Naivasha',
  'Samburu',
  'Shaba',
  'Buffalo Springs',
  'Mount Kenya',
  'Aberdare',
  'Diani',
  'Watamu',
  'Malindi',
  'Mombasa',
  'Lamu',
  'Kilifi',
  'Zanzibar',
  'Ngorongoro',
  'Serengeti',
  'Nairobi',
]

const CATEGORY_RULES = [
  { category: 'Safari', pattern: /\b(safari|game ?drive|wildlife|big five|maasai mara|masai mara|amboseli|tsavo|nakuru|samburu|national (park|reserve)|wildebeest)\b/i },
  { category: 'Beach escape', pattern: /\b(beach(es)?|coast(al)?|island|snorkel\w*|dhow|zanzibar|lamu|watamu|diani|malindi|kilifi)\b/i },
  { category: 'Air adventure', pattern: /\b(balloon|scenic flight|helicopter|sky ?div\w*|microlight|fly[- ]?in)\b/i },
  { category: 'Camping', pattern: /\b(camping|campsite|budget camp|public camp)\b/i },
  { category: 'Road trip', pattern: /\b(road ?trip|self ?drive|overland)\b/i },
  { category: 'Hiking', pattern: /\b(hik(e|ing)|trek\w*|kilimanjaro|summit|aberdare)\b/i },
  { category: 'Group travel', pattern: /\b(group (tour|travel|departure)|join a group|group joining)\b/i },
]

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  ldquo: '\u201c',
  rdquo: '\u201d',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  pound: '\u00a3',
  euro: '\u20ac',
  middot: '\u00b7',
  bull: '\u2022',
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

function codePointToString(code) {
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => codePointToString(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => codePointToString(Number(dec)))
    .replace(/&([a-z][a-z0-9]*);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max - 1).trim()}\u2026` : value
}

function slugify(value) {
  const slug = value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (slug || 'imported-tour').slice(0, 180)
}

function parseAmount(value) {
  const cleaned = String(value).replace(/[^\d.]/g, '')
  const amount = Number(cleaned)
  return Number.isFinite(amount) ? amount : 0
}

/** Collapses a page into one text line per block, keeping @@H@@/@@LI@@ markers. */
function toTextLines(html) {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n@@H@@${stripTags(inner)}\n`)
    .replace(/<li[^>]*>/gi, '\n@@LI@@')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|footer|tr|td|ul|ol|table|dd|dt|blockquote|figure)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')

  return decodeEntities(cleaned)
    .split('\n')
    .map((line) => line.replace(/[\t\u00a0 ]+/g, ' ').trim())
    .filter(Boolean)
}

function readSections(lines) {
  const sections = [{ heading: '', items: [] }]
  for (const line of lines) {
    const heading = line.match(/^@@H@@\s*(.+)$/)
    if (heading) {
      sections.push({ heading: heading[1].trim(), items: [] })
      continue
    }
    const current = sections[sections.length - 1]
    current.items.push(line.startsWith('@@LI@@') ? line.slice('@@LI@@'.length).trim() : line)
  }
  return sections
}

function metaContent(html, names) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = tag.match(/(?:property|name)=["']([^"']+)["']/i)?.[1]?.toLowerCase()
    if (!key || !names.includes(key)) continue
    const content = tag.match(/content=["']([\s\S]*?)["']/i)?.[1]
    if (content?.trim()) return decodeEntities(content).trim()
  }
  return ''
}

function absoluteUrl(src, base) {
  if (!src) return ''
  const value = src.trim()
  if (!value || value.startsWith('data:') || value.startsWith('javascript:')) return ''
  try {
    return new URL(value, base).toString()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// Structured data (JSON-LD) helpers
// ---------------------------------------------------------------------------

function jsonLdNodes(html) {
  const nodes = []
  const pattern = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = pattern.exec(html)) !== null) {
    const raw = match[1].replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '').trim()
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      collectNodes(parsed, nodes)
    } catch {
      // A malformed block on the page should not stop the import.
    }
  }
  return nodes
}

function collectNodes(value, nodes) {
  if (Array.isArray(value)) {
    for (const entry of value) collectNodes(entry, nodes)
    return
  }
  if (!value || typeof value !== 'object') return
  nodes.push(value)
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item', 'hasPart', 'offers', 'itinerary', 'subjectOf']) {
    if (key in value) collectNodes(value[key], nodes)
  }
}

const TOUR_TYPES = ['product', 'touristtrip', 'trip', 'tour', 'travelaction', 'service', 'offer']

function typeScore(node) {
  const types = [node['@type']].flat().filter((type) => typeof type === 'string').map((type) => type.toLowerCase())
  return types.reduce((score, type) => score + (TOUR_TYPES.includes(type) ? 2 : 0), 0)
}

function pickTourNode(nodes) {
  const candidates = nodes.filter(
    (node) => typeof node.name === 'string' && node.name.trim().length > 3 && !node['@type']?.toString().toLowerCase().includes('breadcrumb'),
  )
  if (candidates.length === 0) return null
  return candidates
    .map((node) => ({ node, score: typeScore(node) + (node.offers ? 2 : 0) + (node.description ? 1 : 0) }))
    .sort((a, b) => b.score - a.score)[0].node
}

function firstOffer(node) {
  const offers = [node?.offers].flat().filter((offer) => offer && typeof offer === 'object')
  const direct = offers.find((offer) => offer.price != null || offer.lowPrice != null)
  if (direct) return direct
  const nested = offers
    .flatMap((offer) => [offer.offers].flat())
    .filter((offer) => offer && typeof offer === 'object')
  return nested.find((offer) => offer.price != null || offer.lowPrice != null) ?? null
}

function jsonLdImages(node) {
  const raw = [node?.image, node?.photo, node?.thumbnailUrl].flat().filter(Boolean)
  return raw
    .map((entry) => (typeof entry === 'string' ? entry : entry?.url ?? entry?.contentUrl ?? ''))
    .filter((entry) => typeof entry === 'string' && entry.trim())
}

function jsonLdItinerary(node) {
  const raw = [node?.itinerary].flat().filter(Boolean)
  const days = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      days.push({ name: '', description: entry })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const elements = [entry.itemListElement, entry.steps].flat().filter(Boolean)
    if (elements.length > 0) {
      for (const element of elements) {
        const item = element?.item ?? element
        if (item && typeof item === 'object') {
          days.push({ name: item.name ?? '', description: item.description ?? item.text ?? '' })
        } else if (typeof item === 'string') {
          days.push({ name: '', description: item })
        }
      }
      continue
    }
    days.push({ name: entry.name ?? '', description: entry.description ?? entry.text ?? '' })
  }
  return days
}

// ---------------------------------------------------------------------------
// Field extraction
// ---------------------------------------------------------------------------

function readImages(html, base, jsonLd) {
  const found = [
    metaContent(html, ['og:image', 'og:image:url', 'twitter:image']),
    ...jsonLd,
  ]
  const imgPattern = /<img\b[^>]*>/gi
  for (const tag of html.match(imgPattern) ?? []) {
    const src =
      tag.match(/\bdata-src=["']([^"']+)["']/i)?.[1] ??
      tag.match(/\bsrc=["']([^"']+)["']/i)?.[1] ??
      tag.match(/\bsrcset=["']([^"'\s,]+)/i)?.[1]
    if (src) found.push(src)
  }

  const skip = /(logo|icon|avatar|sprite|placeholder|favicon|payment|badge|pixel|spinner|arrow)/i
  const seen = new Set()
  const images = []
  for (const entry of found) {
    const url = absoluteUrl(entry, base)
    if (!url || skip.test(url) || seen.has(url)) continue
    if (/\.(svg|gif)(\?|$)/i.test(url)) continue
    seen.add(url)
    images.push(url)
    if (images.length >= MAX_GALLERY + 1) break
  }
  return images
}

function sectionMatch(sections, pattern, reject) {
  return sections.filter((section) => pattern.test(section.heading) && !(reject && reject.test(section.heading)))
}

function listFromSections(sections, pattern, { reject, max = MAX_LIST_ITEMS } = {}) {
  const matched = sectionMatch(sections, pattern, reject)
  const items = []
  for (const section of matched) {
    for (const item of section.items) {
      const value = item.replace(/^[-•*\u2022]\s*/, '').trim()
      if (value.length < 3 || value.length > 300) continue
      if (/^(read more|book now|enquire|share|home|menu|next|previous)$/i.test(value)) continue
      if (!items.includes(value)) items.push(value)
      if (items.length >= max) return items
    }
  }
  return items
}

function readItinerary(lines) {
  // Work from the flattened lines (not per-heading sections): day plans are
  // often h3 headings, which would otherwise sit in their own section.
  const entries = lines
    .map((line) => ({
      heading: line.startsWith('@@H@@'),
      text: line.replace(/^@@(?:H|LI)@@\s*/, '').replace(/^[-•*\u2022]\s*/, '').trim(),
    }))
    .filter((entry) => entry.text.length > 0)

  const start = entries.findIndex(
    (entry) => entry.heading && /\b(itinerary|day[- ]by[- ]day|program(me)?|safari schedule)\b/i.test(entry.text),
  )
  let region = entries
  if (start >= 0) {
    const stop = entries.findIndex(
      (entry, index) =>
        index > start && entry.heading && ITINERARY_STOP.test(entry.text),
    )
    region = entries.slice(start + 1, stop > start ? stop : entries.length)
  }

  const days = []
  let current = null
  for (const entry of region) {
    const value = entry.text
    const dayHeading = value.match(/^(?:\d{1,2}\.\s*)?day\s*(\d{1,2})\b\s*[:\-–—.]?\s*(.*)$/i)
    if (dayHeading) {
      current = {
        day: `Day ${Number(dayHeading[1])}`,
        title: truncate(dayHeading[2].trim(), 160),
        details: [],
      }
      days.push(current)
      if (days.length >= MAX_ITINERARY_DAYS) break
      continue
    }
    if (!current) {
      // Some pages start the plan with the title, then the first "Day 1" line.
      if (entry.heading || value.length < 40) continue
      current = { day: 'Day 1', title: truncate(value, 160), details: [] }
      days.push(current)
      continue
    }
    // Section labels such as "Included" or "Price" are often plain bold text.
    if (value.length <= 45 && ITINERARY_STOP.test(value)) break
    if (!current.title && current.details.length === 0 && value.length <= 160) {
      current.title = truncate(value, 160)
      continue
    }
    if (value.length >= 3 && current.details.length < MAX_DETAILS_PER_DAY) {
      current.details.push(truncate(value, 300))
    }
  }

  return days.filter((day) => day.title || day.details.length > 0)
}

function readDuration(text, isoDuration) {
  let days = 0
  let nights = 0

  const compact = text.match(/(\d{1,2})\s*d\s*\/\s*(\d{1,2})\s*n\b/i)
  if (compact) {
    days = Number(compact[1])
    nights = Number(compact[2])
  }
  if (!days) {
    const withNights = text.match(/(\d{1,2})\s*days?\b[^\n]{0,30}?(\d{1,2})\s*nights?/i)
    if (withNights) {
      days = Number(withNights[1])
      nights = Number(withNights[2])
    }
  }
  if (!days) {
    const daysOnly = text.match(/(\d{1,2})\s*days?\b/i)
    if (daysOnly) days = Number(daysOnly[1])
  }
  if (!nights) {
    const nightsOnly = text.match(/(\d{1,2})\s*nights?\b/i)
    if (nightsOnly) nights = Number(nightsOnly[1])
  }
  if (!days && isoDuration) {
    const iso = isoDuration.match(/P(\d+)D/i)
    if (iso) days = Number(iso[1])
  }

  if (!days) days = nights > 0 ? nights + 1 : 1
  if (!nights && days > 1) nights = days - 1

  return {
    durationDays: clamp(days, 1, 90),
    durationNights: clamp(nights, 0, 90),
  }
}

function readPrices(text, offer) {
  let price = 0
  let priceUsd = 0

  const offerPrice = offer?.price ?? offer?.lowPrice
  const currency = String(offer?.priceCurrency ?? '').toUpperCase()
  if (offerPrice != null) {
    const amount = parseAmount(offerPrice)
    if (currency === 'USD' || currency === 'US$') priceUsd = amount
    else if (currency === 'KES' || currency === 'KSH') price = amount
    else if (amount >= 200) priceUsd = amount
    else price = amount
  }

  if (!price) {
    const kes = text.match(/(?:KES|KShs?|Ksh\.?)\s*([\d,]{3,})/i)
    if (kes) price = parseAmount(kes[1])
  }
  if (!priceUsd) {
    const usd = text.match(/(?:US\$|USD|US\s?\$)\s*([\d,]{3,})/i) ?? text.match(/\$\s?([\d,]{3,})/)
    if (usd) priceUsd = parseAmount(usd[1])
  }

  return { price, priceUsd }
}

function detectDestination(text) {
  for (const name of DESTINATION_NAMES) {
    if (new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
      return name === 'Masai Mara' ? 'Maasai Mara' : name
    }
  }
  return ''
}

function countMatches(text, pattern) {
  if (!text) return 0
  const matches = text.match(new RegExp(pattern.source, 'gi'))
  return matches ? matches.length : 0
}

function detectCategory({ title, description, body }, fallback) {
  if (fallback) return fallback
  let best = { category: 'Safari', score: 0 }
  for (const rule of CATEGORY_RULES) {
    // A word in the title says much more than one in the footer navigation.
    const score =
      countMatches(title, rule.pattern) * 3 +
      countMatches(description, rule.pattern) * 2 +
      Math.min(countMatches(body, rule.pattern), 4)
    if (score > best.score) best = { category: rule.category, score }
  }
  return best.category
}

function cleanTitle(value, siteName) {
  let title = decodeEntities(value).replace(/\s+/g, ' ').trim()
  if (siteName) {
    const suffix = new RegExp(`\\s*[|\\-–—·]\\s*${siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
    title = title.replace(suffix, '').trim()
  }
  // "3-Day Mara Safari | Book your trip with Acme Tours" -> keep the trip name.
  const parts = title.split(/\s*[|•]\s*|\s+[–—]\s+/).filter(Boolean)
  if (parts.length > 1 && parts[0].trim().length >= 12) title = parts[0].trim()
  return truncate(title || 'Imported tour', 180)
}

// ---------------------------------------------------------------------------
// Page -> tour
// ---------------------------------------------------------------------------

function extractTour(html, url, options) {
  const base = url
  const lines = toTextLines(html)
  const sections = readSections(lines)
  const nodes = jsonLdNodes(html)
  const node = pickTourNode(nodes)
  const offer = firstOffer(node)
  const siteName = metaContent(html, ['og:site_name', 'application-name'])

  const plainText = lines
    .filter((line) => !line.startsWith('@@H@@'))
    .map((line) => line.replace(/^@@\w+@@/, ''))
    .join('\n')

  const rawTitle = node?.name || metaContent(html, ['og:title', 'twitter:title']) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ''
  const title = cleanTitle(String(rawTitle), siteName)

  const descriptionSource =
    (typeof node?.description === 'string' && node.description) ||
    metaContent(html, ['og:description', 'description', 'twitter:description']) ||
    sections.find((section) => /about|overview|introduction|experience/i.test(section.heading))?.items.join(' ') ||
    ''
  const description = truncate(
    stripTags(descriptionSource).replace(/\s+/g, ' ').trim(),
    MAX_DESCRIPTION,
  )

  const { durationDays, durationNights } = readDuration(plainText, node?.duration ?? '')
  const { price, priceUsd } = readPrices(plainText, offer)

  const highlights = listFromSections(sections, /\b(highlights?|at a glance|trip summary)\b/i, { max: MAX_HIGHLIGHTS })
  const included = listFromSections(sections, /\b(included|inclusions?|package includes|price includes|cost includes)\b/i, {
    reject: /not included|excluded|excludes/i,
  })
  const excluded = listFromSections(sections, /\b(excluded|exclusions?|not included|price excludes|does not include)\b/i)
  const optionalActivities = listFromSections(sections, /\b(optional|extras?|add-?ons?)\b/i, { max: 20 })
  const idealFor = listFromSections(sections, /\b(ideal for|perfect for|who (?:is )?this|suitable for)\b/i, { max: 20 })
  const accommodation =
    sections.find((section) => /\b(accommodation|where you(?:'|’)ll stay|lodges?|hotels?)\b/i.test(section.heading))
      ?.items.find((item) => item.length > 3 && item.length <= 500) ?? ''

  const itinerary = readItinerary(lines)
  const images = readImages(html, base, jsonLdImages(node))
  const heroImageUrl = options.photos ? images[0] ?? '' : ''
  const galleryImageUrls = options.photos ? images.slice(1, MAX_GALLERY + 1) : []

  const destinationName = detectDestination(`${title}\n${description}\n${plainText}`)
  const category = detectCategory({ title, description, body: plainText }, options.category)

  const notes = []
  if (!price && !priceUsd) notes.push('no price found')
  if (itinerary.length === 0) notes.push('no day-by-day itinerary found')
  if (included.length === 0) notes.push('no inclusions found')

  return {
    tour: {
      title,
      slug: slugify(title),
      category,
      durationDays,
      durationNights,
      price,
      priceUsd: priceUsd || null,
      pricingNote: notes.length > 0 ? `Imported draft — ${notes.join('; ')}. Confirm before publishing.` : 'Imported draft. Confirm prices before publishing.',
      description,
      tagline: '',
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
  }
}

// ---------------------------------------------------------------------------
// Fetching and CLI
// ---------------------------------------------------------------------------

async function fetchPage(url, timeout) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': USER_AGENT,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-KE,en;q=0.9',
    },
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('html')) throw new Error(`That URL returned ${contentType || 'an unknown content type'}, not an HTML page.`)
  return response.text()
}

function readInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function printUsage() {
  console.log(`Scrape tour pages into LinkUps Adventures import JSON.

Usage:
  node scripts/scrape-tours.mjs <url> [url...]
  node scripts/scrape-tours.mjs --file urls.txt
  node scripts/scrape-tours.mjs --url <url> --url <url> --out tours-import.json

Options:
  --file <path>     Read one tour URL per line from a file.
  --url <url>       Add a tour URL (repeatable; same as passing it directly).
  --out <path>      Where to write the JSON (default tours-import.json).
  --category <name> Force a LinkUps category, e.g. "Safari" or "Beach escape".
  --delay <ms>      Wait between requests (default 1000).
  --timeout <ms>    Per-request timeout (default 25000).
  --no-photos       Leave image fields empty so you can add your own photos.
  --help            Show this message.

The output is an array you can paste into Admin -> Import tours, or load as a
file there. Everything lands as a draft.`)
}

async function main() {
  let parsed
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        url: { type: 'string', multiple: true, default: [] },
        file: { type: 'string' },
        out: { type: 'string', default: 'tours-import.json' },
        category: { type: 'string' },
        delay: { type: 'string', default: '1000' },
        timeout: { type: 'string', default: '25000' },
        'no-photos': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (error) {
    console.error(`Could not read the arguments: ${error instanceof Error ? error.message : error}\n`)
    printUsage()
    process.exitCode = 1
    return
  }

  const { values, positionals } = parsed
  if (values.help) {
    printUsage()
    return
  }

  const urls = [...positionals, ...values.url]
  if (values.file) {
    const contents = await readFile(path.resolve(values.file), 'utf8')
    urls.push(
      ...contents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#')),
    )
  }

  const unique = [...new Set(urls)]
  if (unique.length === 0) {
    printUsage()
    process.exitCode = 1
    return
  }

  const delay = readInteger(values.delay, 1000)
  const timeout = readInteger(values.timeout, 25000) || 25000
  const options = { category: values.category, photos: !values['no-photos'] }
  const tours = []
  const failures = []
  const usedSlugs = new Set()

  for (const [index, url] of unique.entries()) {
    process.stdout.write(`[${index + 1}/${unique.length}] ${url}\n`)
    try {
      const html = await fetchPage(url, timeout)
      const { tour, notes } = extractTour(html, url, options)

      let slug = tour.slug
      let suffix = 2
      while (usedSlugs.has(slug)) {
        slug = `${tour.slug}-${suffix}`
        suffix += 1
      }
      usedSlugs.add(slug)
      tour.slug = slug

      tours.push(tour)
      console.log(`  ok  ${tour.title} (${tour.category}, ${tour.durationDays}d/${tour.durationNights}n)`)
      if (notes.length > 0) console.log(`      review: ${notes.join('; ')}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ url, error: message })
      console.log(`  failed: ${message}`)
    }
    if (index < unique.length - 1 && delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  const outPath = path.resolve(values.out)
  await writeFile(outPath, `${JSON.stringify(tours, null, 2)}\n`, 'utf8')

  console.log(`\nWrote ${tours.length} tour${tours.length === 1 ? '' : 's'} to ${outPath}`)
  if (failures.length > 0) {
    console.log(`${failures.length} page${failures.length === 1 ? '' : 's'} could not be scraped:`)
    for (const failure of failures) console.log(`  - ${failure.url}: ${failure.error}`)
  }
  console.log('Next: Admin -> Import tours -> load that file -> import, then edit each draft.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
