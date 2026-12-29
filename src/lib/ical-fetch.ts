/** Guarded download of a user-supplied calendar URL. Server only (Node DNS and net). */
import "server-only";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

export function isPrivateAddress(address: string) {
  return PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

async function assertPublicUrl(url: URL) {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Calendar URL must be http, https or webcal");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  // ponytail: DNS is resolved again by fetch (rebinding window). Pin the address
  // with a custom dispatcher if untrusted tenants ever get access.
  if (addresses.some(isPrivateAddress)) {
    throw new Error("Calendar URL points to a private network address");
  }
}

/** Download a feed from a user-supplied URL (SSRF, size and time limited). */
export async function fetchIcalFeed(rawUrl: string): Promise<string> {
  let url = new URL(rawUrl.trim().replace(/^webcal:/i, "https:"));
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertPublicUrl(url);
    const res = await fetch(url, {
      redirect: "manual",
      signal,
      cache: "no-store",
      headers: { accept: "text/calendar, text/plain;q=0.8" },
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`Calendar feed returned HTTP ${res.status}`);

    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error("Calendar feed is larger than 2 MB");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  throw new Error("Calendar feed redirected too many times");
}
