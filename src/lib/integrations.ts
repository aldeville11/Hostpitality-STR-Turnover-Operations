import { prisma } from "./db";
import { writeAuditLog } from "./audit";
import { validateEntityOwnership } from "./tenant";
import { parseJson } from "./json";
import { enqueueJob } from "./jobs";
import { feedHost, parseIcal } from "./ical";

type CreateTurnoverInput = {
  companyId: string;
  userId: string;
  propertyId: string;
  bookingId?: string;
  priority?: string;
  notes?: string;
  actorName?: string;
};

async function createTurnoverFromBookingSafe(input: CreateTurnoverInput) {
  const { createTurnoverFromBooking } = await import("./turnovers");
  return createTurnoverFromBooking(input);
}

export const INTEGRATION_PROVIDERS = [
  "AIRBNB",
  "VRBO",
  "DIRECT",
  "GOOGLE_CALENDAR",
  "OUTLOOK",
  "ICAL",
  "EMAIL",
  "SMS",
  "STORAGE",
] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const INTEGRATION_CATEGORIES = [
  "BOOKING",
  "CALENDAR",
  "MESSAGING",
  "STORAGE",
] as const;
export type IntegrationCategory = (typeof INTEGRATION_CATEGORIES)[number];

export const INTEGRATION_CATALOG: Array<{
  provider: IntegrationProvider;
  category: IntegrationCategory;
  name: string;
  description: string;
}> = [
  {
    provider: "AIRBNB",
    category: "BOOKING",
    name: "Airbnb",
    description: "Sync Airbnb reservations into turnovers.",
  },
  {
    provider: "VRBO",
    category: "BOOKING",
    name: "Vrbo",
    description: "Sync Vrbo reservations and cancellations.",
  },
  {
    provider: "DIRECT",
    category: "BOOKING",
    name: "Direct bookings",
    description: "Import direct / PMS channel reservations.",
  },
  {
    provider: "GOOGLE_CALENDAR",
    category: "CALENDAR",
    name: "Google Calendar",
    description: "Import Google Calendar events alongside scheduling.",
  },
  {
    provider: "OUTLOOK",
    category: "CALENDAR",
    name: "Outlook Calendar",
    description: "Import Outlook calendar events for turnover windows.",
  },
  {
    provider: "ICAL",
    category: "CALENDAR",
    name: "Property calendar feeds (iCal)",
    description:
      "One-way import from each property's calendar URL (Guesty, Airbnb, Vrbo, Google and other iCal feeds).",
  },
  {
    provider: "EMAIL",
    category: "MESSAGING",
    name: "Email notifications",
    description: "Deliver assignment, QA, and issue updates by email.",
  },
  {
    provider: "SMS",
    category: "MESSAGING",
    name: "SMS notifications",
    description: "SMS hooks for urgent field updates.",
  },
  {
    provider: "STORAGE",
    category: "STORAGE",
    name: "File storage",
    description: "Store QA photos, issue photos, and operational documents.",
  },
];

export function integrationStatusTone(
  status: string
): "neutral" | "success" | "warning" | "danger" | "info" | "accent" {
  switch (status) {
    case "CONNECTED":
      return "success";
    case "SYNCING":
      return "info";
    case "ERROR":
      return "danger";
    case "DISABLED":
      return "warning";
    default:
      return "neutral";
  }
}

export function formatSyncTime(value: Date | string | null | undefined) {
  if (!value) return "Never";
  const d = typeof value === "string" ? new Date(value) : value;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

type NormalizedBooking = {
  externalId: string;
  propertyUnitCode?: string;
  propertyId?: string;
  guestName: string;
  checkIn: Date;
  checkOut: Date;
  status: "CONFIRMED" | "CANCELLED" | "CHANGED";
  source: string;
};

function catalogEntry(provider: string) {
  return INTEGRATION_CATALOG.find((c) => c.provider === provider);
}

export async function ensureIntegrations(companyId: string) {
  for (const item of INTEGRATION_CATALOG) {
    await prisma.integration.upsert({
      where: {
        companyId_provider: { companyId, provider: item.provider },
      },
      create: {
        companyId,
        provider: item.provider,
        category: item.category,
        name: item.name,
        status: "DISCONNECTED",
        enabled: false,
        configJson: JSON.stringify({ description: item.description }),
      },
      update: {
        name: item.name,
        category: item.category,
      },
    });
  }
}

export async function listIntegrations(companyId: string) {
  await ensureIntegrations(companyId);
  const integrations = await prisma.integration.findMany({
    where: { companyId },
    include: {
      syncEvents: { orderBy: { startedAt: "desc" }, take: 1 },
      _count: {
        select: { webhookLogs: true, syncEvents: true, storedFiles: true, calendarEvents: true },
      },
    },
    orderBy: [{ category: "asc" }, { name: "asc" }],
  });

  return integrations.map((i) => ({
    ...i,
    config: parseJson<Record<string, unknown>>(i.configJson, {}),
    catalog: catalogEntry(i.provider),
  }));
}

export async function getIntegrationDetail(companyId: string, id: string) {
  await ensureIntegrations(companyId);
  const integration = await prisma.integration.findFirst({
    where: { id, companyId },
    include: {
      syncEvents: { orderBy: { startedAt: "desc" }, take: 20 },
      webhookLogs: { orderBy: { createdAt: "desc" }, take: 30 },
      calendarEvents: { orderBy: { startsAt: "desc" }, take: 20 },
      storedFiles: { orderBy: { createdAt: "desc" }, take: 20 },
    },
  });
  if (!integration) return null;

  const properties = await prisma.property.findMany({
    where: { companyId, active: true },
    select: { id: true, name: true, unitCode: true, bookingSource: true, calendarStatus: true },
    orderBy: { name: "asc" },
  });

  return {
    integration: {
      ...integration,
      config: parseJson<Record<string, unknown>>(integration.configJson, {}),
      catalog: catalogEntry(integration.provider),
    },
    properties,
  };
}

export async function connectIntegration(input: {
  companyId: string;
  userId: string;
  actorName?: string;
  integrationId: string;
  externalAccount?: string;
  config?: Record<string, unknown>;
}) {
  const integration = await prisma.integration.findFirst({
    where: { id: input.integrationId, companyId: input.companyId },
  });
  if (!integration) throw new Error("Integration not found");

  const config = {
    ...parseJson<Record<string, unknown>>(integration.configJson, {}),
    ...(input.config ?? {}),
  };

  const updated = await prisma.integration.update({
    where: { id: integration.id },
    data: {
      status: "CONNECTED",
      enabled: true,
      externalAccount:
        input.externalAccount?.trim() ||
        (integration.provider === "ICAL"
          ? "Property calendar URLs"
          : `${integration.provider.toLowerCase()}@hostpitality.app`),
      connectedAt: new Date(),
      disabledAt: null,
      lastError: null,
      configJson: JSON.stringify(config),
    },
  });

  await prisma.integrationSyncEvent.create({
    data: {
      integrationId: integration.id,
      type: "RECONNECT",
      status: "SUCCESS",
      summary: `Connected ${integration.name}`,
      completedAt: new Date(),
    },
  });

  await writeAuditLog({
    companyId: input.companyId,
    userId: input.userId,
    action: "integration.connected",
    entityType: "Integration",
    entityId: integration.id,
    metadata: { provider: integration.provider },
  });

  return updated;
}

export async function setIntegrationEnabled(input: {
  companyId: string;
  userId: string;
  integrationId: string;
  enabled: boolean;
}) {
  const integration = await prisma.integration.findFirst({
    where: { id: input.integrationId, companyId: input.companyId },
  });
  if (!integration) throw new Error("Integration not found");

  const updated = await prisma.integration.update({
    where: { id: integration.id },
    data: {
      enabled: input.enabled,
      status: input.enabled
        ? integration.status === "DISABLED"
          ? "CONNECTED"
          : integration.status === "DISCONNECTED"
            ? "CONNECTED"
            : integration.status
        : "DISABLED",
      disabledAt: input.enabled ? null : new Date(),
      connectedAt: input.enabled ? integration.connectedAt ?? new Date() : integration.connectedAt,
      lastError: input.enabled ? null : integration.lastError,
    },
  });

  await prisma.integrationSyncEvent.create({
    data: {
      integrationId: integration.id,
      type: input.enabled ? "ENABLE" : "DISABLE",
      status: "SUCCESS",
      summary: input.enabled ? `Enabled ${integration.name}` : `Disabled ${integration.name}`,
      completedAt: new Date(),
    },
  });

  await writeAuditLog({
    companyId: input.companyId,
    userId: input.userId,
    action: input.enabled ? "integration.enabled" : "integration.disabled",
    entityType: "Integration",
    entityId: integration.id,
  });

  return updated;
}

async function upsertNormalizedBooking(input: {
  companyId: string;
  userId: string;
  actorName?: string;
  booking: NormalizedBooking;
  integrationId: string;
}) {
  const property = input.booking.propertyId
    ? await prisma.property.findFirst({
        where: { id: input.booking.propertyId, companyId: input.companyId },
      })
    : input.booking.propertyUnitCode
      ? await prisma.property.findFirst({
          where: {
            companyId: input.companyId,
            unitCode: input.booking.propertyUnitCode,
          },
        })
      : null;
  if (!property) return { skipped: true as const, reason: "property_not_found" };

  const existing = await prisma.booking.findFirst({
    where: {
      propertyId: property.id,
      externalId: input.booking.externalId,
    },
    include: { turnover: true },
  });

  if (input.booking.status === "CANCELLED") {
    if (!existing) {
      await prisma.integrationWebhookLog.create({
        data: {
          companyId: input.companyId,
          integrationId: input.integrationId,
          eventType: "booking.cancelled",
          externalId: input.booking.externalId,
          payloadJson: JSON.stringify(input.booking),
          status: "IGNORED",
          resultJson: JSON.stringify({ reason: "unknown_booking" }),
          processedAt: new Date(),
        },
      });
      return { skipped: true as const, reason: "unknown_cancelled" };
    }

    await prisma.booking.update({
      where: { id: existing.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        lastSyncedAt: new Date(),
        guestName: input.booking.guestName,
        checkIn: input.booking.checkIn,
        checkOut: input.booking.checkOut,
      },
    });

    if (
      existing.turnover &&
      !["COMPLETED", "CANCELLED"].includes(existing.turnover.status)
    ) {
      await prisma.turnover.update({
        where: { id: existing.turnover.id },
        data: { status: "CANCELLED", notes: "Cancelled via booking source sync" },
      });
      await prisma.turnoverStatusEvent.create({
        data: {
          turnoverId: existing.turnover.id,
          fromStatus: existing.turnover.status,
          toStatus: "CANCELLED",
          note: "Booking cancelled by channel sync",
          actorId: input.userId,
          actorName: input.actorName ?? "integration",
        },
      });
    }

    await prisma.integrationWebhookLog.create({
      data: {
        companyId: input.companyId,
        integrationId: input.integrationId,
        eventType: "booking.cancelled",
        externalId: input.booking.externalId,
        payloadJson: JSON.stringify(input.booking),
        status: "PROCESSED",
        resultJson: JSON.stringify({ bookingId: existing.id }),
        processedAt: new Date(),
      },
    });

    return { updated: true as const, bookingId: existing.id, cancelled: true as const };
  }

  if (existing) {
    const changed =
      existing.checkOut.getTime() !== input.booking.checkOut.getTime() ||
      existing.checkIn.getTime() !== input.booking.checkIn.getTime() ||
      existing.guestName !== input.booking.guestName ||
      input.booking.status === "CHANGED";

    await prisma.booking.update({
      where: { id: existing.id },
      data: {
        guestName: input.booking.guestName,
        checkIn: input.booking.checkIn,
        checkOut: input.booking.checkOut,
        source: input.booking.source,
        status: "CONFIRMED",
        cancelledAt: null,
        lastSyncedAt: new Date(),
      },
    });

    if (existing.status === "CANCELLED" && existing.turnover?.status === "CANCELLED") {
      const restored = property.defaultVendorId ? "ASSIGNED" : "SCHEDULED";
      await prisma.turnover.update({
        where: { id: existing.turnover.id },
        data: { status: restored },
      });
      await prisma.turnoverStatusEvent.create({
        data: {
          turnoverId: existing.turnover.id,
          fromStatus: "CANCELLED",
          toStatus: restored,
          note: "Booking restored by channel sync",
          actorId: input.userId,
          actorName: input.actorName ?? "integration",
        },
      });
    }

    if (changed && existing.turnover && existing.turnover.status !== "COMPLETED") {
      const buffer = property.turnoverBufferMins ?? 60;
      const windowStart = new Date(input.booking.checkOut.getTime() + buffer * 60 * 1000);
      const windowEnd = new Date(windowStart.getTime() + 4 * 60 * 60 * 1000);
      await prisma.turnover.update({
        where: { id: existing.turnover.id },
        data: {
          windowStart,
          windowEnd,
          deadlineAt: windowEnd,
          notes: `Updated from ${input.booking.source} booking change`,
        },
      });
    }

    await prisma.integrationWebhookLog.create({
      data: {
        companyId: input.companyId,
        integrationId: input.integrationId,
        eventType: changed ? "booking.changed" : "booking.unchanged",
        externalId: input.booking.externalId,
        payloadJson: JSON.stringify(input.booking),
        status: "PROCESSED",
        resultJson: JSON.stringify({ bookingId: existing.id, changed }),
        processedAt: new Date(),
      },
    });

    // Ensure turnover exists for active booking
    if (!existing.turnover) {
      const created = await createTurnoverFromBookingSafe({
        companyId: input.companyId,
        userId: input.userId,
        propertyId: property.id,
        bookingId: existing.id,
        actorName: input.actorName,
        notes: `Created from ${input.booking.source} sync`,
      });
      return {
        updated: true as const,
        bookingId: existing.id,
        turnoverId: created.turnoverId,
        createdTurnover: created.created,
      };
    }

    return { updated: true as const, bookingId: existing.id, changed };
  }

  const booking = await prisma.booking.create({
    data: {
      propertyId: property.id,
      externalId: input.booking.externalId,
      guestName: input.booking.guestName,
      checkIn: input.booking.checkIn,
      checkOut: input.booking.checkOut,
      source: input.booking.source,
      status: "CONFIRMED",
      lastSyncedAt: new Date(),
    },
  });

  const created = await createTurnoverFromBookingSafe({
    companyId: input.companyId,
    userId: input.userId,
    propertyId: property.id,
    bookingId: booking.id,
    actorName: input.actorName,
    notes: `Created from ${input.booking.source} sync`,
  });

  await prisma.integrationWebhookLog.create({
    data: {
      companyId: input.companyId,
      integrationId: input.integrationId,
      eventType: "booking.created",
      externalId: input.booking.externalId,
      payloadJson: JSON.stringify(input.booking),
      status: "PROCESSED",
      resultJson: JSON.stringify({
        bookingId: booking.id,
        turnoverId: created.turnoverId,
      }),
      processedAt: new Date(),
    },
  });

  return {
    created: true as const,
    bookingId: booking.id,
    turnoverId: created.turnoverId,
  };
}

type FeedSource = { propertyId: string; propertyName: string; host: string };

/** Owner blocks are not guest stays, so they never create turnovers. */
const BLOCK_SUMMARY = /not available|^blocked\b/i;

async function syncIcalFeeds(input: {
  companyId: string;
  userId: string;
  actorName?: string;
  integration: { id: string };
  fetchFeed: (url: string) => Promise<string>;
}) {
  const company = await prisma.company.findUniqueOrThrow({
    where: { id: input.companyId },
    select: { timezone: true },
  });
  const properties = await prisma.property.findMany({
    where: { companyId: input.companyId, active: true, calendarUrl: { not: null } },
    select: { id: true, name: true, calendarUrl: true },
    orderBy: { name: "asc" },
  });
  if (!properties.length) throw new Error("No active property has a calendar URL");

  const stats = { created: 0, updated: 0, skipped: 0, fetched: 0 };
  const feeds: FeedSource[] = [];
  const errors: string[] = [];

  for (const property of properties) {
    const url = property.calendarUrl!;
    const host = feedHost(url);
    try {
      const events = parseIcal(await input.fetchFeed(url), company.timezone);
      feeds.push({ propertyId: property.id, propertyName: property.name, host });
      stats.fetched += events.length;

      const now = Date.now();
      const seen = new Set<string>();

      for (const event of events) {
        const externalId = `ical:${event.uid}`;
        seen.add(externalId);

        const stale = event.end.getTime() < now - 24 * 60 * 60 * 1000;
        if (stale || event.recurring || BLOCK_SUMMARY.test(event.summary)) {
          stats.skipped += 1;
          continue;
        }

        const existing = await prisma.booking.findFirst({
          where: { propertyId: property.id, externalId },
          select: { status: true },
        });
        if (event.cancelled && (!existing || existing.status === "CANCELLED")) {
          stats.skipped += 1;
          continue;
        }

        const result = await upsertNormalizedBooking({
          companyId: input.companyId,
          userId: input.userId,
          actorName: input.actorName,
          integrationId: input.integration.id,
          booking: {
            externalId,
            propertyId: property.id,
            guestName: event.summary || "Guest",
            checkIn: event.start,
            checkOut: event.end,
            status: event.cancelled ? "CANCELLED" : "CONFIRMED",
            source: "ical",
          },
        });
        if ("created" in result) stats.created += 1;
        else if ("updated" in result && !("changed" in result && !result.changed)) {
          stats.updated += 1;
        } else stats.skipped += 1;

        await recordCalendarEvent({
          companyId: input.companyId,
          integrationId: input.integration.id,
          propertyId: property.id,
          externalId,
          host,
          event,
          turnoverId: "turnoverId" in result ? result.turnoverId : undefined,
        });
      }

      // Booking feeds cancel by dropping the event. Only future stays are cancelled.
      const removed = await prisma.booking.findMany({
        where: {
          propertyId: property.id,
          property: { companyId: input.companyId },
          externalId: { startsWith: "ical:", notIn: [...seen] },
          status: { not: "CANCELLED" },
          checkIn: { gt: new Date(now) },
        },
      });
      for (const booking of removed) {
        await upsertNormalizedBooking({
          companyId: input.companyId,
          userId: input.userId,
          actorName: input.actorName,
          integrationId: input.integration.id,
          booking: {
            externalId: booking.externalId!,
            propertyId: property.id,
            guestName: booking.guestName ?? "Guest",
            checkIn: booking.checkIn,
            checkOut: booking.checkOut,
            status: "CANCELLED",
            source: "ical",
          },
        });
        await prisma.calendarEvent.deleteMany({
          where: {
            companyId: input.companyId,
            integrationId: input.integration.id,
            externalId: `${property.id}:${booking.externalId}`,
          },
        });
        stats.updated += 1;
      }

      await prisma.property.update({
        where: { id: property.id },
        data: { calendarStatus: "synced", calendarSyncedAt: new Date() },
      });
    } catch (err) {
      const message = `${property.name} (${host}): ${err instanceof Error ? err.message : "failed"}`;
      errors.push(message);
      await prisma.integrationWebhookLog.create({
        data: {
          companyId: input.companyId,
          integrationId: input.integration.id,
          eventType: "ical.feed_failed",
          payloadJson: JSON.stringify({ propertyId: property.id, host }),
          status: "FAILED",
          error: message,
          processedAt: new Date(),
        },
      });
    }
  }

  return { stats, feeds, errors };
}

async function recordCalendarEvent(input: {
  companyId: string;
  integrationId: string;
  propertyId: string;
  externalId: string;
  host: string;
  event: { summary: string; start: Date; end: Date };
  turnoverId?: string;
}) {
  const externalId = `${input.propertyId}:${input.externalId}`;
  const data = {
    title: input.event.summary || "Guest",
    startsAt: input.event.start,
    endsAt: input.event.end,
    rawJson: JSON.stringify({ feedHost: input.host }),
    ...(input.turnoverId ? { linkedTurnoverId: input.turnoverId } : {}),
  };
  await prisma.calendarEvent.upsert({
    where: { integrationId_externalId: { integrationId: input.integrationId, externalId } },
    create: {
      ...data,
      companyId: input.companyId,
      integrationId: input.integrationId,
      propertyId: input.propertyId,
      externalId,
      source: "ICAL",
    },
    update: data,
  });
}

async function syncMessagingProvider(input: {
  companyId: string;
  integration: { id: string; provider: string; name: string };
}) {
  const channel = input.integration.provider === "SMS" ? "sms" : "email";
  const job = await enqueueJob({
    companyId: input.companyId,
    type: "notification.dispatch",
    payload: {
      title: `${input.integration.name} connected`,
      body: `Test ${channel} delivery from Hostpitality integrations.`,
      type: `integration.${channel}`,
      channel,
    },
  });

  await prisma.integrationWebhookLog.create({
    data: {
      companyId: input.companyId,
      integrationId: input.integration.id,
      eventType: `${channel}.test`,
      payloadJson: JSON.stringify({ jobId: job.id }),
      status: "PROCESSED",
      resultJson: JSON.stringify({ queued: true, jobId: job.id }),
      processedAt: new Date(),
    },
  });

  return { created: 1, updated: 0, skipped: 0, fetched: 1 };
}

async function syncStorageProvider(input: {
  companyId: string;
  integration: { id: string; provider: string; name: string };
}) {
  const samples = [
    {
      entityType: "QaInspection",
      filename: "kitchen-wide.jpg",
      label: "QA photo",
      source: "QA",
      mimeType: "image/jpeg",
    },
    {
      entityType: "Issue",
      filename: "vanity-crack.jpg",
      label: "Issue photo",
      source: "ISSUE",
      mimeType: "image/jpeg",
    },
    {
      entityType: "Turnover",
      filename: "access-instructions.pdf",
      label: "Ops document",
      source: "DOCUMENT",
      mimeType: "application/pdf",
    },
  ];

  let created = 0;
  let skipped = 0;

  const issue = await prisma.issue.findFirst({
    where: { companyId: input.companyId },
    orderBy: { createdAt: "desc" },
  });
  const turnover = await prisma.turnover.findFirst({
    where: { companyId: input.companyId },
    orderBy: { createdAt: "desc" },
  });
  const inspection = await prisma.qaInspection.findFirst({
    where: { companyId: input.companyId },
    orderBy: { createdAt: "desc" },
  });

  for (const sample of samples) {
    const entityId =
      sample.entityType === "Issue"
        ? issue?.id
        : sample.entityType === "QaInspection"
          ? inspection?.id
          : turnover?.id;
    if (!entityId) {
      skipped += 1;
      continue;
    }

    const storageKey = `${input.companyId}/${sample.entityType}/${entityId}/${sample.filename}`;
    const existing = await prisma.storedFile.findFirst({
      where: { companyId: input.companyId, storageKey },
    });
    if (existing) {
      skipped += 1;
      continue;
    }

    await prisma.storedFile.create({
      data: {
        companyId: input.companyId,
        integrationId: input.integration.id,
        entityType: sample.entityType,
        entityId,
        filename: sample.filename,
        mimeType: sample.mimeType,
        sizeBytes: 240_000,
        storageKey,
        url: `https://files.hostpitality.app/${storageKey}`,
        source: sample.source,
        label: sample.label,
      },
    });
    created += 1;
  }

  return { created, updated: 0, skipped, fetched: samples.length };
}

export async function runIntegrationSync(input: {
  companyId: string;
  userId: string;
  actorName?: string;
  integrationId: string;
  /** Pass fetchIcalFeed; kept out of this module because client code imports it. */
  fetchFeed: (url: string) => Promise<string>;
}) {
  const integration = await prisma.integration.findFirst({
    where: { id: input.integrationId, companyId: input.companyId },
  });
  if (!integration) throw new Error("Integration not found");
  if (
    (integration.category === "BOOKING" || integration.category === "CALENDAR") &&
    integration.provider !== "ICAL"
  ) {
    throw new Error(
      `${integration.name} has no live sync. Use Property calendar feeds (iCal) instead.`
    );
  }
  if (!integration.enabled && integration.status !== "CONNECTED") {
    throw new Error("Connect and enable this integration before syncing");
  }
  if (integration.status === "DISABLED") {
    throw new Error("Integration is disabled");
  }

  await prisma.integration.update({
    where: { id: integration.id },
    data: { status: "SYNCING", lastError: null },
  });

  const startedAt = new Date();
  try {
    let stats = { created: 0, updated: 0, skipped: 0, fetched: 0 };
    let feeds: FeedSource[] = [];
    let feedErrors: string[] = [];
    if (integration.provider === "ICAL") {
      ({ stats, feeds, errors: feedErrors } = await syncIcalFeeds({
        companyId: input.companyId,
        userId: input.userId,
        actorName: input.actorName,
        integration,
        fetchFeed: input.fetchFeed,
      }));
    } else if (integration.category === "MESSAGING") {
      stats = await syncMessagingProvider({
        companyId: input.companyId,
        integration,
      });
    } else if (integration.category === "STORAGE") {
      stats = await syncStorageProvider({
        companyId: input.companyId,
        integration,
      });
    }

    const event = await prisma.integrationSyncEvent.create({
      data: {
        integrationId: integration.id,
        type: "SYNC",
        status: feedErrors.length ? "FAILED" : "SUCCESS",
        summary: `Synced ${integration.name}${
          feeds.length
            ? ` from ${feeds.map((f) => `${f.host} (${f.propertyName})`).join(", ")}`
            : ""
        }: ${stats.created} created, ${stats.updated} updated, ${stats.skipped} skipped`,
        detailJson: JSON.stringify(feeds.length ? { ...stats, feeds } : stats),
        error: feedErrors.join("; ") || null,
        recordsCreated: stats.created,
        recordsUpdated: stats.updated,
        recordsSkipped: stats.skipped,
        startedAt,
        completedAt: new Date(),
      },
    });

    await prisma.integration.update({
      where: { id: integration.id },
      data: {
        status: feedErrors.length ? "ERROR" : "CONNECTED",
        enabled: true,
        lastSyncAt: new Date(),
        ...(feedErrors.length ? {} : { lastSuccessAt: new Date() }),
        lastError: feedErrors.join("; ") || null,
        syncCursor: event.id,
      },
    });

    await writeAuditLog({
      companyId: input.companyId,
      userId: input.userId,
      action: "integration.synced",
      entityType: "Integration",
      entityId: integration.id,
      metadata: stats,
    });

    if (feedErrors.length) {
      return { ok: false as const, stats, eventId: event.id, error: feedErrors.join("; ") };
    }
    return { ok: true as const, stats, eventId: event.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed";
    await prisma.integrationSyncEvent.create({
      data: {
        integrationId: integration.id,
        type: "SYNC",
        status: "FAILED",
        summary: `Sync failed for ${integration.name}`,
        error: message,
        startedAt,
        completedAt: new Date(),
      },
    });
    await prisma.integration.update({
      where: { id: integration.id },
      data: { status: "ERROR", lastSyncAt: new Date(), lastError: message },
    });
    throw err;
  }
}

/** Messaging hook used by operational workflows without replacing them. */
export async function notifyViaIntegrations(input: {
  companyId: string;
  title: string;
  body: string;
  type: string;
  userId?: string | null;
  channels?: Array<"EMAIL" | "SMS">;
}) {
  const channels = input.channels ?? ["EMAIL", "SMS"];
  const integrations = await prisma.integration.findMany({
    where: {
      companyId: input.companyId,
      provider: { in: channels },
      enabled: true,
      status: { in: ["CONNECTED", "SYNCING"] },
    },
  });

  const jobs = [];
  for (const integration of integrations) {
    const channel = integration.provider === "SMS" ? "sms" : "email";
    const job = await enqueueJob({
      companyId: input.companyId,
      type: "notification.dispatch",
      payload: {
        title: input.title,
        body: input.body,
        type: input.type,
        userId: input.userId ?? null,
        channel,
        integrationId: integration.id,
      },
    });
    await prisma.integrationWebhookLog.create({
      data: {
        companyId: input.companyId,
        integrationId: integration.id,
        eventType: `${channel}.notify`,
        payloadJson: JSON.stringify({
          title: input.title,
          body: input.body,
          type: input.type,
        }),
        status: "PROCESSED",
        resultJson: JSON.stringify({ jobId: job.id }),
        processedAt: new Date(),
      },
    });
    jobs.push(job.id);
  }
  return { queued: jobs.length, jobIds: jobs };
}

export async function listFilesForEntity(input: {
  companyId: string;
  entityType: string;
  entityId: string;
}) {
  await validateEntityOwnership(input.companyId, input.entityType, input.entityId);
  return prisma.storedFile.findMany({
    where: {
      companyId: input.companyId,
      entityType: input.entityType,
      entityId: input.entityId,
    },
    include: { integration: { select: { id: true, name: true, provider: true } } },
    orderBy: { createdAt: "desc" },
  });
}

export async function attachStoredFile(input: {
  companyId: string;
  userId: string;
  entityType: string;
  entityId: string;
  filename: string;
  label?: string;
  source?: string;
  mimeType?: string;
}) {
  const storage = await prisma.integration.findFirst({
    where: {
      companyId: input.companyId,
      provider: "STORAGE",
      enabled: true,
      status: { in: ["CONNECTED", "SYNCING"] },
    },
  });
  if (!storage) throw new Error("Connect and enable file storage first");

  await validateEntityOwnership(input.companyId, input.entityType, input.entityId);

  const safeName = input.filename.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  const storageKey = `${input.companyId}/${input.entityType}/${input.entityId}/${Date.now()}-${safeName}`;
  const file = await prisma.storedFile.create({
    data: {
      companyId: input.companyId,
      integrationId: storage.id,
      entityType: input.entityType,
      entityId: input.entityId,
      filename: safeName,
      mimeType: input.mimeType ?? "application/octet-stream",
      sizeBytes: 128_000,
      storageKey,
      url: `https://files.hostpitality.app/${storageKey}`,
      source: input.source ?? "UPLOAD",
      label: input.label ?? safeName,
    },
  });

  await writeAuditLog({
    companyId: input.companyId,
    userId: input.userId,
    action: "integration.file_attached",
    entityType: input.entityType,
    entityId: input.entityId,
    metadata: { fileId: file.id, storageKey },
  });

  return file;
}

export type IntegrationListItem = Awaited<ReturnType<typeof listIntegrations>>[number];
export type IntegrationDetailPayload = NonNullable<
  Awaited<ReturnType<typeof getIntegrationDetail>>
>;
