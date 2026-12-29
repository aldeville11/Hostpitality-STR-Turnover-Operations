import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createTestPrisma } from "./helpers/db-guard";
import { createCompany, createProperty, createUser } from "./helpers/factories";
import { parseIcal } from "@/lib/ical";
import { fetchIcalFeed, isPrivateAddress } from "@/lib/ical-fetch";
import { ensureIntegrations, runIntegrationSync } from "@/lib/integrations";
import { syncTurnoversFromCalendars } from "@/lib/turnovers";

const DAY = 24 * 60 * 60 * 1000;
const stamp = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10).replace(/-/g, "");
const calendar = (...events: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
const vevent = (uid: string, from: number, to: number, summary: string) =>
  [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${stamp(from)}`,
    `DTEND;VALUE=DATE:${stamp(to)}`,
    `SUMMARY:${summary}`,
    "END:VEVENT",
  ].join("\r\n");

describe("iCal parsing", () => {
  it("handles folding, time zones, all-day dates and nested alarms", () => {
    const events = parseIcal(
      calendar(
        "BEGIN:VEVENT\r\nUID:a\r\nDTSTART;VALUE=DATE:20270110\r\nDTEND;VALUE=DATE:20270113\r\nSUMMARY:Jane\r\n  Doe\r\nBEGIN:VALARM\r\nSUMMARY:alarm\r\nEND:VALARM\r\nEND:VEVENT",
        "BEGIN:VEVENT\r\nUID:b\r\nDTSTART;TZID=America/New_York:20270710T160000\r\nDTEND:20270712T150000Z\r\nSTATUS:CANCELLED\r\nEND:VEVENT"
      ),
      "America/Los_Angeles"
    );
    expect(events[0].summary).toBe("Jane Doe");
    expect(events[0].start.toISOString()).toBe("2027-01-10T23:00:00.000Z"); // 15:00 PST
    expect(events[0].end.toISOString()).toBe("2027-01-13T19:00:00.000Z"); // 11:00 PST
    expect(events[1].start.toISOString()).toBe("2027-07-10T20:00:00.000Z"); // 16:00 EDT
    expect(events[1].cancelled).toBe(true);
  });

  it("rejects truncated or non-calendar bodies", () => {
    expect(() => parseIcal("<html></html>", "UTC")).toThrow(/complete iCal/);
    expect(() => parseIcal("BEGIN:VCALENDAR\r\nBEGIN:VEVENT", "UTC")).toThrow(/complete iCal/);
  });

  it("refuses private network targets", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    await expect(fetchIcalFeed("http://127.0.0.1/a.ics")).rejects.toThrow(/private network/);
    await expect(fetchIcalFeed("http://[::1]/a.ics")).rejects.toThrow(/private network/);
    await expect(fetchIcalFeed("file:///etc/passwd")).rejects.toThrow(/http/);
  });
});

describe("iCal sync", () => {
  let prisma: PrismaClient;
  const companyIds: string[] = [];
  let companyId: string;
  let userId: string;
  let propertyId: string;
  let otherPropertyId: string;
  let integrationId: string;
  let feed = "";
  const requested: string[] = [];

  const sync = (id = integrationId) =>
    runIntegrationSync({
      companyId,
      userId,
      integrationId: id,
      fetchFeed: async (url) => {
        requested.push(url);
        return feed;
      },
    });
  const bookings = () =>
    prisma.booking.findMany({
      where: { propertyId },
      include: { turnover: true },
      orderBy: { checkIn: "asc" },
    });

  beforeAll(async () => {
    prisma = createTestPrisma();
    const company = await createCompany(prisma);
    const other = await createCompany(prisma);
    companyIds.push(company.id, other.id);
    companyId = company.id;
    userId = (await createUser(prisma, { companyId })).id;
    propertyId = (await createProperty(prisma, companyId)).id;
    otherPropertyId = (await createProperty(prisma, other.id)).id;
    await prisma.property.update({
      where: { id: propertyId },
      data: { calendarUrl: "https://feeds.example.com/mine.ics?t=SECRETTOKEN" },
    });
    await prisma.property.update({
      where: { id: otherPropertyId },
      data: { calendarUrl: "https://feeds.example.com/theirs.ics" },
    });
    await ensureIntegrations(companyId);
    await prisma.integration.updateMany({
      where: { companyId },
      data: { enabled: true, status: "CONNECTED" },
    });
    integrationId = (
      await prisma.integration.findFirstOrThrow({ where: { companyId, provider: "ICAL" } })
    ).id;
  });

  afterAll(async () => {
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
    await prisma.$disconnect();
  });

  it("creates a booking and turnover from the feed, once, and only for this company", async () => {
    feed = calendar(vevent("stay-1", 5, 8, "Jane Doe"), vevent("block-1", 10, 11, "Airbnb (Not available)"));
    const first = await sync();
    expect(first.stats).toMatchObject({ fetched: 2, created: 1, skipped: 1 });
    const second = await sync();
    expect(second.stats).toMatchObject({ created: 0, updated: 0, skipped: 2 });

    const rows = await bookings();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "ical", guestName: "Jane Doe", externalId: "ical:stay-1" });
    expect(rows[0].turnover?.companyId).toBe(companyId);
    expect(await prisma.booking.count({ where: { propertyId: otherPropertyId } })).toBe(0);
    expect(requested.every((url) => url.includes("mine.ics"))).toBe(true);
  });

  it("logs the feed host as the source, without the secret URL or mock records", async () => {
    const [events, logs, calendarEvents] = await Promise.all([
      prisma.integrationSyncEvent.findMany({ where: { integrationId } }),
      prisma.integrationWebhookLog.findMany({ where: { integrationId } }),
      prisma.calendarEvent.findMany({ where: { integrationId } }),
    ]);
    expect(events[0].summary).toContain("feeds.example.com");
    const text = JSON.stringify([events, logs, calendarEvents]);
    expect(text).not.toContain("SECRETTOKEN");
    expect(text).not.toMatch(/Rivera|Patel|Chen|Owner hold|demo/);
    expect(calendarEvents).toHaveLength(1);
  });

  it("cancels a stay removed from the feed and restores it if it returns", async () => {
    const kept = feed;
    feed = calendar();
    await sync();
    let [row] = await bookings();
    expect(row.status).toBe("CANCELLED");
    expect(row.turnover?.status).toBe("CANCELLED");

    feed = kept;
    await sync();
    [row] = await bookings();
    expect(row.status).toBe("CONFIRMED");
    expect(row.turnover?.status).toBe("SCHEDULED");
  });

  it("records a failed feed without cancelling anything", async () => {
    feed = "<html>gateway error</html>";
    const result = await sync();
    expect(result.ok).toBe(false);
    expect((await bookings())[0].status).toBe("CONFIRMED");
    const integration = await prisma.integration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(integration.status).toBe("ERROR");
  });

  it("Sync calendars never invents a booking and stays inside the access scope", async () => {
    const before = await prisma.booking.count({ where: { propertyId } });
    expect(await syncTurnoversFromCalendars({ companyId, userId })).toEqual([]);
    expect(await prisma.booking.count({ where: { propertyId } })).toBe(before);

    const pending = await prisma.booking.create({
      data: { propertyId, checkIn: new Date(Date.now() + 20 * DAY), checkOut: new Date(Date.now() + 22 * DAY) },
    });
    const none = { allProperties: false, propertyIds: [] };
    expect(await syncTurnoversFromCalendars({ companyId, userId, accessScope: none })).toEqual([]);
    const results = await syncTurnoversFromCalendars({
      companyId,
      userId,
      accessScope: { allProperties: false, propertyIds: [propertyId] },
    });
    expect(results).toMatchObject([{ propertyId, bookingId: pending.id, created: true }]);
  });

  it("refuses the providers that used to return mock data", async () => {
    const before = await prisma.booking.count({ where: { propertyId } });
    for (const provider of ["AIRBNB", "VRBO", "DIRECT", "GOOGLE_CALENDAR", "OUTLOOK"]) {
      const row = await prisma.integration.findFirstOrThrow({ where: { companyId, provider } });
      await expect(sync(row.id)).rejects.toThrow(/no live sync/);
    }
    expect(await prisma.booking.count({ where: { propertyId } })).toBe(before);
  });
});
