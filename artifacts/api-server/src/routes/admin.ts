import { Router, type IRouter } from "express";
import type { RowDataPacket } from "mysql2/promise";
import {
  CreateAdventureBody,
  CreateAdventureResponse,
  ListAdminAdventuresResponse,
  ListAdminBookingsResponse,
  ListAdminEnquiriesResponse,
  UpdateAdventureBody,
  UpdateAdventureParams,
  UpdateAdventureResponse,
  UpdateBookingBody,
  UpdateBookingParams,
  UpdateBookingResponse,
  UpdateEnquiryBody,
  UpdateEnquiryParams,
  UpdateEnquiryResponse,
} from "@workspace/api-zod";
import {
  adventureColumns,
  adventureResponse,
  type AdventureRow,
} from "../lib/adventure";
import { executeSql, selectRows, type SqlParameter } from "../lib/mysql";
import { scrapeKenyanTourSources, scrapeTours } from "../lib/tour-scraper";
import { requireAdmin } from "../middleware/admin-auth";

const router: IRouter = Router();

interface BookingRow extends RowDataPacket {
  id: number | string;
  reference: string;
  fullName: string;
  email: string;
  phone: string;
  adventureTitle: string | null;
  travelDate: string | null;
  travellers: number;
  specialRequests: string | null;
  status: string;
  paymentStatus: string;
  totalAmount: number | string;
  createdAt: string;
}

interface EnquiryRow extends RowDataPacket {
  id: number | string;
  name: string;
  email: string;
  phone: string | null;
  service: string | null;
  message: string;
  status: string;
  createdAt: string;
}

const bookingSelect = `
  SELECT
    b.id,
    b.reference,
    b.full_name AS fullName,
    b.email,
    b.phone,
    a.title AS adventureTitle,
    DATE_FORMAT(b.travel_date, '%Y-%m-%d') AS travelDate,
    b.travellers,
    b.special_requests AS specialRequests,
    b.status,
    b.payment_status AS paymentStatus,
    b.total_amount AS totalAmount,
    DATE_FORMAT(b.created_at, '%Y-%m-%dT%H:%i:%s.000Z') AS createdAt
  FROM bookings b
  LEFT JOIN adventures a ON a.id = b.adventure_id
`;

function bookingResponse(row: BookingRow) {
  return {
    id: Number(row.id),
    reference: row.reference,
    fullName: row.fullName,
    email: row.email,
    phone: row.phone,
    adventureTitle: row.adventureTitle,
    travelDate: row.travelDate,
    travellers: Number(row.travellers),
    specialRequests: row.specialRequests,
    status: row.status,
    paymentStatus: row.paymentStatus,
    totalAmount: Number(row.totalAmount),
    createdAt: row.createdAt,
  };
}

async function findBooking(id: number): Promise<BookingRow | undefined> {
  const rows = await selectRows<BookingRow>(
    `${bookingSelect}
     WHERE b.id = ?
     LIMIT 1`,
    [id],
  );
  return rows[0];
}

async function findEnquiry(id: number): Promise<EnquiryRow | undefined> {
  const rows = await selectRows<EnquiryRow>(
    `SELECT
       id,
       name,
       email,
       phone,
       service,
       message,
       status,
       DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.000Z') AS createdAt
     FROM enquiries
     WHERE id = ?
     LIMIT 1`,
    [id],
  );
  return rows[0];
}

router.get(
  "/admin/bookings",
  requireAdmin,
  async (_req, res): Promise<void> => {
    const rows = await selectRows<BookingRow>(
      `${bookingSelect}
       ORDER BY b.created_at DESC
       LIMIT 500`,
    );
    res.json(ListAdminBookingsResponse.parse(rows.map(bookingResponse)));
  },
);

router.patch(
  "/admin/bookings/:id",
  requireAdmin,
  async (req, res): Promise<void> => {
    const params = UpdateBookingParams.safeParse(req.params);
    const body = UpdateBookingBody.safeParse(req.body);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    await executeSql("UPDATE bookings SET status = ? WHERE id = ?", [
      body.data.status,
      params.data.id,
    ]);
    const booking = await findBooking(params.data.id);
    if (!booking) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    res.json(UpdateBookingResponse.parse(bookingResponse(booking)));
  },
);

router.get(
  "/admin/enquiries",
  requireAdmin,
  async (_req, res): Promise<void> => {
    const rows = await selectRows<EnquiryRow>(
      `SELECT
         id,
         name,
         email,
         phone,
         service,
         message,
         status,
         DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.000Z') AS createdAt
       FROM enquiries
       ORDER BY created_at DESC
       LIMIT 500`,
    );
    res.json(ListAdminEnquiriesResponse.parse(rows));
  },
);

router.patch(
  "/admin/enquiries/:id",
  requireAdmin,
  async (req, res): Promise<void> => {
    const params = UpdateEnquiryParams.safeParse(req.params);
    const body = UpdateEnquiryBody.safeParse(req.body);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    await executeSql("UPDATE enquiries SET status = ? WHERE id = ?", [
      body.data.status,
      params.data.id,
    ]);
    const enquiry = await findEnquiry(params.data.id);
    if (!enquiry) {
      res.status(404).json({ error: "Enquiry not found." });
      return;
    }
    res.json(UpdateEnquiryResponse.parse(enquiry));
  },
);

router.get(
  "/admin/adventures",
  requireAdmin,
  async (_req, res): Promise<void> => {
    const rows = await selectRows<AdventureRow>(
      `SELECT ${adventureColumns}
       FROM adventures a
       LEFT JOIN destinations d ON d.id = a.destination_id
       ORDER BY a.is_featured DESC, a.title ASC`,
    );
    res.json(
      ListAdminAdventuresResponse.parse(rows.map(adventureResponse)),
    );
  },
);

router.post(
  "/admin/adventures",
  requireAdmin,
  async (req, res): Promise<void> => {
    const body = CreateAdventureBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    const input = body.data;
    const result = await executeSql(
      `INSERT INTO adventures
         (destination_id, slug, title, category, duration_days, duration_nights,
          price, price_usd, pricing_note, description, tagline, accommodation,
          highlights, itinerary, included, excluded, optional_activities,
          ideal_for, hero_image_url, gallery_image_urls, is_featured, is_published)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.destinationId ?? null,
        input.slug,
        input.title.trim(),
        input.category.trim(),
        input.durationDays,
        input.durationNights,
        input.price,
        input.priceUsd ?? null,
        input.pricingNote?.trim() || null,
        input.description?.trim() || null,
        input.tagline?.trim() || null,
        input.accommodation?.trim() || null,
        JSON.stringify(input.highlights ?? []),
        JSON.stringify(input.itinerary ?? []),
        JSON.stringify(input.included ?? []),
        JSON.stringify(input.excluded ?? []),
        JSON.stringify(input.optionalActivities ?? []),
        JSON.stringify(input.idealFor ?? []),
        input.heroImageUrl?.trim() || null,
        JSON.stringify(input.galleryImageUrls ?? []),
        input.isFeatured ?? false,
        input.isPublished,
      ],
    );
    const rows = await selectRows<AdventureRow>(
      `SELECT ${adventureColumns}
       FROM adventures a
       LEFT JOIN destinations d ON d.id = a.destination_id
       WHERE a.id = ?
       LIMIT 1`,
      [result.insertId],
    );
    res
      .status(201)
      .json(
        CreateAdventureResponse.parse(adventureResponse(rows[0])),
      );
  },
);

interface DestinationLookupRow extends RowDataPacket {
  id: number | string;
  name: string;
  slug: string;
}

interface SlugRow extends RowDataPacket {
  slug: string;
}

interface BulkAdventureInput {
  slug: string;
  title: string;
  category: string;
  durationDays: number;
  durationNights: number;
  price: number;
  priceUsd?: number | null;
  pricingNote?: string;
  description?: string;
  tagline?: string;
  accommodation?: string;
  destinationId?: number | null;
  highlights?: string[];
  itinerary?: { day: string; title: string; details: string[] }[];
  included?: string[];
  excluded?: string[];
  optionalActivities?: string[];
  idealFor?: string[];
  heroImageUrl?: string;
  galleryImageUrls?: string[];
  isFeatured?: boolean;
  isPublished: boolean;
}

const BULK_IMPORT_LIMIT = 300;

const adventureColumnList = `
  destination_id, slug, title, category, duration_days, duration_nights,
  price, price_usd, pricing_note, description, tagline, accommodation,
  highlights, itinerary, included, excluded, optional_activities,
  ideal_for, hero_image_url, gallery_image_urls, is_featured, is_published`;

function adventureColumnValues(
  input: BulkAdventureInput,
  destinationId: number | null,
): SqlParameter[] {
  return [
    destinationId,
    input.slug,
    input.title.trim(),
    input.category.trim(),
    input.durationDays,
    input.durationNights,
    input.price,
    input.priceUsd ?? null,
    input.pricingNote?.trim() || null,
    input.description?.trim() || null,
    input.tagline?.trim() || null,
    input.accommodation?.trim() || null,
    JSON.stringify(input.highlights ?? []),
    JSON.stringify(input.itinerary ?? []),
    JSON.stringify(input.included ?? []),
    JSON.stringify(input.excluded ?? []),
    JSON.stringify(input.optionalActivities ?? []),
    JSON.stringify(input.idealFor ?? []),
    input.heroImageUrl?.trim() || null,
    JSON.stringify(input.galleryImageUrls ?? []),
    input.isFeatured ?? false,
    input.isPublished,
  ];
}

function validationMessage(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 4)
    .map((issue) => `${issue.path.join(".") || "tour"}: ${issue.message}`)
    .join("; ");
}

interface ImportedItem {
  index: number;
  slug: string | null;
  title: string | null;
  sourceUrl: string | null;
  status: "created" | "updated" | "skipped" | "invalid";
  id?: number | string;
  error?: string;
  warnings?: string[];
}

interface ImportReport {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  invalid: number;
  items: ImportedItem[];
}

/** Shared by the bulk import and the one-click Kenyan import. */
async function importAdventureItems(
  rawItems: unknown[],
  onDuplicate: "skip" | "update",
): Promise<ImportReport> {
  const destinationRows = await selectRows<DestinationLookupRow>(
    "SELECT id, name, slug FROM destinations",
  );
  const destinationById = new Map<number, string>();
  const destinationByName = new Map<string, number>();
  const destinationBySlug = new Map<string, number>();
  for (const row of destinationRows) {
    const id = Number(row.id);
    destinationById.set(id, row.name);
    destinationByName.set(row.name.trim().toLowerCase(), id);
    destinationBySlug.set(row.slug.trim().toLowerCase(), id);
  }

  const slugRows = await selectRows<SlugRow>("SELECT slug FROM adventures");
  const existingSlugs = new Set(slugRows.map((row) => row.slug));

  const items: ImportedItem[] = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let invalid = 0;

  for (const [index, rawItem] of rawItems.entries()) {
    const raw =
      rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
        ? (rawItem as Record<string, unknown>)
        : {};
    const rawTitle = typeof raw.title === "string" ? raw.title.trim() : null;
    const rawSlug = typeof raw.slug === "string" ? raw.slug.trim() : null;
    const sourceUrl = typeof raw.sourceUrl === "string" ? raw.sourceUrl : null;

    const parsed = CreateAdventureBody.safeParse(raw);
    if (!parsed.success) {
      invalid += 1;
      items.push({
        index,
        slug: rawSlug,
        title: rawTitle,
        sourceUrl,
        status: "invalid",
        error: validationMessage(parsed.error),
      });
      continue;
    }

    const input = parsed.data as BulkAdventureInput;
    const warnings: string[] = [];
    let destinationId: number | null = input.destinationId ?? null;

    if (destinationId !== null) {
      if (!destinationById.has(destinationId)) {
        warnings.push("That destination no longer exists; saved without one.");
        destinationId = null;
      }
    } else {
      const requestedName =
        typeof raw.destinationName === "string" ? raw.destinationName.trim() : "";
      const requestedSlug =
        typeof raw.destinationSlug === "string"
          ? raw.destinationSlug.trim().toLowerCase()
          : "";
      const matched =
        (requestedName
          ? destinationByName.get(requestedName.toLowerCase())
          : undefined) ??
        (requestedSlug ? destinationBySlug.get(requestedSlug) : undefined);
      if (matched !== undefined) destinationId = matched;
      else if (requestedName || requestedSlug) {
        warnings.push(
          `No destination matched “${requestedName || requestedSlug}”; saved without one.`,
        );
      }
    }

    const exists = existingSlugs.has(input.slug);
    const values = adventureColumnValues(input, destinationId);

    if (exists && onDuplicate === "skip") {
      skipped += 1;
      items.push({
        index,
        slug: input.slug,
        title: input.title,
        sourceUrl,
        status: "skipped",
        warnings: [
          ...warnings,
          "A tour with this slug already exists; skipped.",
        ],
      });
      continue;
    }

    try {
      if (exists) {
        await executeSql(
          `UPDATE adventures
           SET destination_id = ?, slug = ?, title = ?, category = ?,
               duration_days = ?, duration_nights = ?, price = ?, price_usd = ?,
               pricing_note = ?, description = ?, tagline = ?, accommodation = ?,
               highlights = ?, itinerary = ?, included = ?, excluded = ?,
               optional_activities = ?, ideal_for = ?, hero_image_url = ?,
               gallery_image_urls = ?, is_featured = ?, is_published = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE slug = ?`,
          [...values, input.slug],
        );
        updated += 1;
        items.push({
          index,
          slug: input.slug,
          title: input.title,
          sourceUrl,
          status: "updated",
          warnings,
        });
      } else {
        if (input.isPublished) {
          warnings.push(
            "Imported as published, so it is already live on the website.",
          );
        }
        const result = await executeSql(
          `INSERT INTO adventures (${adventureColumnList})
           VALUES (${values.map(() => "?").join(", ")})`,
          values,
        );
        existingSlugs.add(input.slug);
        created += 1;
        items.push({
          index,
          slug: input.slug,
          title: input.title,
          sourceUrl,
          status: "created",
          id: result.insertId,
          warnings,
        });
      }
    } catch (error) {
      invalid += 1;
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : "";
      items.push({
        index,
        slug: input.slug,
        title: input.title,
        sourceUrl,
        status: "invalid",
        error:
          code === "ER_DUP_ENTRY"
            ? "Another tour already uses this slug."
            : "The tour could not be saved.",
      });
    }
  }

  return {
    total: rawItems.length,
    created,
    updated,
    skipped,
    invalid,
    items,
  };
}

router.post(
  "/admin/adventures/bulk",
  requireAdmin,
  async (req, res): Promise<void> => {
    const payload: unknown = req.body;
    const envelope =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as { items?: unknown; adventures?: unknown; onDuplicate?: unknown })
        : null;
    const rawItems = Array.isArray(payload)
      ? payload
      : Array.isArray(envelope?.items)
        ? (envelope.items as unknown[])
        : Array.isArray(envelope?.adventures)
          ? (envelope.adventures as unknown[])
          : null;

    if (!rawItems) {
      res.status(400).json({
        error:
          'Send an array of tours, or an object shaped like { "items": [...] }.',
      });
      return;
    }
    if (rawItems.length === 0) {
      res.status(400).json({ error: "No tours were sent to import." });
      return;
    }
    if (rawItems.length > BULK_IMPORT_LIMIT) {
      res.status(400).json({
        error: `Import ${BULK_IMPORT_LIMIT} tours or fewer at a time.`,
      });
      return;
    }

    const onDuplicate = envelope?.onDuplicate === "update" ? "update" : "skip";
    res.status(201).json(await importAdventureItems(rawItems, onDuplicate));
  },
);

/**
 * One click: scan the built-in Kenyan operator catalogue, keep the Kenyan
 * tours, and import new ones as drafts.
 */
router.post(
  "/admin/adventures/import-kenya",
  requireAdmin,
  async (req, res): Promise<void> => {
    const body = (req.body ?? {}) as { category?: unknown; photos?: unknown };
    try {
      const scan = await scrapeKenyanTourSources({
        category:
          typeof body.category === "string" && body.category.trim()
            ? body.category.trim()
            : undefined,
        photos: body.photos !== false,
      });
      const report =
        scan.tours.length > 0
          ? await importAdventureItems(scan.tours, "skip")
          : null;
      res.status(201).json({
        found: scan.tours.length,
        sources: scan.sources,
        import: report,
      });
    } catch (error) {
      res.status(400).json({
        error:
          error instanceof Error
            ? error.message
            : "The Kenyan operators could not be scanned.",
      });
    }
  },
);

router.post(
  "/admin/adventures/scrape",
  requireAdmin,
  async (req, res): Promise<void> => {
    const body = (req.body ?? {}) as {
      urls?: unknown;
      category?: unknown;
      photos?: unknown;
      discover?: unknown;
    };
    const rawUrls = Array.isArray(body.urls)
      ? body.urls
      : typeof body.urls === "string"
        ? body.urls.split(/[\s,]+/)
        : [];
    const urls = rawUrls
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);

    if (urls.length === 0) {
      res.status(400).json({
        error: "Paste at least one tour page URL to scan.",
      });
      return;
    }

    try {
      const result = await scrapeTours(urls, {
        category:
          typeof body.category === "string" && body.category.trim()
            ? body.category.trim()
            : undefined,
        photos: body.photos !== false,
        discover: body.discover !== false,
      });
      res.json({
        total: result.tours.length,
        tours: result.tours,
        pages: result.pages,
      });
    } catch (error) {
      res.status(400).json({
        error:
          error instanceof Error
            ? error.message
            : "Those pages could not be scanned.",
      });
    }
  },
);

router.patch(
  "/admin/adventures/:id",
  requireAdmin,
  async (req, res): Promise<void> => {
    const params = UpdateAdventureParams.safeParse(req.params);
    const body = UpdateAdventureBody.safeParse(req.body);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    const columns: Record<string, string> = {
      destinationId: "destination_id",
      slug: "slug",
      title: "title",
      category: "category",
      durationDays: "duration_days",
      durationNights: "duration_nights",
      price: "price",
      priceUsd: "price_usd",
      pricingNote: "pricing_note",
      description: "description",
      tagline: "tagline",
      accommodation: "accommodation",
      highlights: "highlights",
      itinerary: "itinerary",
      included: "included",
      excluded: "excluded",
      optionalActivities: "optional_activities",
      idealFor: "ideal_for",
      heroImageUrl: "hero_image_url",
      galleryImageUrls: "gallery_image_urls",
      isFeatured: "is_featured",
      isPublished: "is_published",
    };
    const jsonFields = new Set([
      "highlights",
      "itinerary",
      "included",
      "excluded",
      "optionalActivities",
      "idealFor",
      "galleryImageUrls",
    ]);
    const assignments: string[] = [];
    const values: SqlParameter[] = [];

    for (const [key, rawValue] of Object.entries(body.data)) {
      if (rawValue === undefined) continue;
      const column = columns[key];
      if (!column) continue;
      assignments.push(`${column} = ?`);
      if (jsonFields.has(key)) {
        values.push(JSON.stringify(rawValue));
      } else if (rawValue === null) {
        values.push(null);
      } else if (typeof rawValue === "string") {
        values.push(
          key !== "slug" && key !== "title" && key !== "category"
            ? rawValue.trim() || null
            : rawValue.trim(),
        );
      } else if (
        typeof rawValue === "number" ||
        typeof rawValue === "boolean"
      ) {
        values.push(rawValue);
      }
    }

    if (assignments.length === 0) {
      res.status(400).json({ error: "Add at least one field to update." });
      return;
    }

    assignments.push("updated_at = CURRENT_TIMESTAMP");
    values.push(params.data.id);
    await executeSql(
      `UPDATE adventures
       SET ${assignments.join(", ")}
       WHERE id = ?`,
      values,
    );

    const rows = await selectRows<AdventureRow>(
      `SELECT ${adventureColumns}
       FROM adventures a
       LEFT JOIN destinations d ON d.id = a.destination_id
       WHERE a.id = ?
       LIMIT 1`,
      [params.data.id],
    );
    if (!rows[0]) {
      res.status(404).json({ error: "Adventure not found." });
      return;
    }
    res.json(
      UpdateAdventureResponse.parse(adventureResponse(rows[0])),
    );
  },
);

export default router;
