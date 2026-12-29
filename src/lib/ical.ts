/** The subset of iCal (RFC 5545) that booking feeds use. Safe to bundle anywhere. */

export type IcalEvent = {
  uid: string;
  summary: string;
  start: Date;
  end: Date;
  cancelled: boolean;
  recurring: boolean;
};

const DEFAULT_CHECK_IN_HOUR = 15;
const DEFAULT_CHECK_OUT_HOUR = 11;

function offsetMs(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(at)
      .map((p) => [p.type, Number(p.value)])
  );
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - at
  );
}

/** Wall-clock time in `timeZone` to a UTC instant. Unknown zone names use `fallback`. */
function zonedToUtc(wallAsUtc: number, timeZone: string, fallback: string) {
  let zone = timeZone;
  try {
    offsetMs(wallAsUtc, zone);
  } catch {
    zone = fallback;
  }
  const guess = wallAsUtc - offsetMs(wallAsUtc, zone);
  return new Date(wallAsUtc - offsetMs(guess, zone));
}

function parseDate(params: string, value: string, timeZone: string, dateOnlyHour: number) {
  const m = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  const wall = Date.UTC(+y, +mo - 1, +d, h ? +h : dateOnlyHour, mi ? +mi : 0, s ? +s : 0);
  if (z) return new Date(wall);
  const tzid = params.match(/TZID="?([^";:]+)/i)?.[1];
  return zonedToUtc(wall, tzid ?? timeZone, timeZone);
}

/**
 * Parse a calendar. Throws on anything that is not a complete VCALENDAR, so a
 * truncated or HTML response can never be mistaken for "all bookings removed".
 * All-day dates become check-in 15:00 and check-out 11:00 in `timeZone`.
 */
export function parseIcal(text: string, timeZone: string): IcalEvent[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r?\n[ \t]/g, "")
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines[0]?.toUpperCase() !== "BEGIN:VCALENDAR" || !lines.some((l) => /^END:VCALENDAR/i.test(l))) {
    throw new Error("Feed is not a complete iCal calendar");
  }

  const events: IcalEvent[] = [];
  let props: Map<string, { params: string; value: string }> | null = null;
  let nested = 0;

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      props = new Map();
      nested = 0;
      continue;
    }
    if (!props) continue;
    if (upper.startsWith("BEGIN:")) nested += 1;
    else if (upper === "END:VEVENT") {
      const uid = props.get("UID")?.value.trim();
      const dtStart = props.get("DTSTART");
      const dtEnd = props.get("DTEND");
      const start =
        dtStart && parseDate(dtStart.params, dtStart.value, timeZone, DEFAULT_CHECK_IN_HOUR);
      const end = dtEnd && parseDate(dtEnd.params, dtEnd.value, timeZone, DEFAULT_CHECK_OUT_HOUR);
      const recurrenceId = props.get("RECURRENCE-ID")?.value;
      // ponytail: events without DTEND (DURATION) and RRULE expansion are not supported;
      // stay bookings are single dated events. Add an iCal library if a feed needs more.
      if (uid && start && end && end > start) {
        events.push({
          uid: recurrenceId ? `${uid}:${recurrenceId}` : uid,
          summary: (props.get("SUMMARY")?.value ?? "")
            .replace(/\\n/gi, " ")
            .replace(/\\([\\;,])/g, "$1")
            .trim(),
          start,
          end,
          cancelled: props.get("STATUS")?.value.toUpperCase() === "CANCELLED",
          recurring: props.has("RRULE"),
        });
      }
      props = null;
    } else if (upper.startsWith("END:")) nested -= 1;
    else if (nested === 0) {
      const m = line.match(/^([A-Za-z0-9-]+)((?:;[^=;:]+=(?:"[^"]*"|[^;:]*))*):(.*)$/);
      if (m) props.set(m[1].toUpperCase(), { params: m[2], value: m[3] });
    }
  }
  return events;
}

/** Host only. Calendar URLs carry secret tokens, so the full URL is never logged. */
export function feedHost(url: string) {
  try {
    return new URL(url.replace(/^webcal:/i, "https:")).hostname;
  } catch {
    return "invalid-url";
  }
}
