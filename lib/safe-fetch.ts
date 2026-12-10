// A guarded fetch for URLs that come from a saved link.
//
// Saving a link makes the server download that page. Without a guard, a link
// like http://169.254.169.254/ (the cloud metadata service), http://localhost
// or a page that redirects to one of those would make our server fetch
// something on its own private network. So before every request, and before
// every redirect hop, this checks:
//  - the scheme is http or https, and the URL carries no user:password@
//  - the hostname isn't localhost / *.localhost / *.local / *.internal
//  - the host isn't, and doesn't resolve (DNS) to, a private or reserved address
//
// A refused URL throws BlockedUrlError. Every caller already treats a failed
// fetch as "couldn't reach the page" (title falls back to the URL, Save TXT
// shows its usual error), so a blocked link behaves like an unreachable one.
//
// Known gap (DNS rebinding): the hostname is resolved here, then fetch()
// resolves it again on its own. A hostile DNS server could answer with a
// public address the first time and a private one the second. Closing that
// needs a custom connection agent that connects to the exact address we
// checked; not worth it while saving a link needs the owner's secret.
import dns from "node:dns/promises";
import { isIP } from "node:net";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Thrown when a URL (or a redirect hop) points somewhere the server mustn't fetch. */
export class BlockedUrlError extends Error {}

/** Every address a hostname resolves to. */
export type Lookup = (hostname: string) => Promise<string[]>;

const systemLookup: Lookup = async (hostname) =>
  // Read through the module object at call time, so tests can stub dns.lookup.
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

export type SafeFetchOptions = {
  /** DNS resolver; defaults to the system's (tests pass a stub). */
  lookup?: Lookup;
  /** fetch implementation; defaults to the global fetch, read at call time. */
  fetchImpl?: typeof fetch;
  /** false: return the first response, even a redirect (its Location is not followed). */
  followRedirects?: boolean;
};

/**
 * fetch() for an untrusted URL: refuses private/internal targets and follows
 * at most 5 redirects itself, checking each one. Throws BlockedUrlError for a
 * refused URL; otherwise behaves like fetch (network errors throw as usual).
 */
export async function safeFetch(url: string, init: RequestInit = {}, options: SafeFetchOptions = {}): Promise<Response> {
  const lookup = options.lookup ?? systemLookup;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  let current = url;
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(current, lookup, init.signal ?? undefined);
    const res = await doFetch(current, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (options.followRedirects === false || !REDIRECT_STATUSES.has(res.status) || !location) return res;
    res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new BlockedUrlError("Too many redirects");
    current = new URL(location, current).href;
  }
}

/** Throws BlockedUrlError unless the URL is http(s) to a public host. */
export async function assertPublicUrl(url: string, lookup: Lookup = systemLookup, signal?: AbortSignal): Promise<void> {
  const host = checkUrlShape(url);
  // An IP literal needs no DNS; checkUrlShape has already judged it.
  if (isIP(host)) return;
  let addresses: string[];
  try {
    addresses = await withAbort(lookup(host), signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new BlockedUrlError(`Couldn't resolve ${host}`);
  }
  if (addresses.length === 0) throw new BlockedUrlError(`Couldn't resolve ${host}`);
  // Refuse if ANY address is private: fetch might connect to that one.
  const bad = addresses.find(isBlockedAddress);
  if (bad) throw new BlockedUrlError(`${host} resolves to a private address`);
}

/**
 * Checks everything that doesn't need DNS, and returns the hostname (IPv6
 * without brackets). WHATWG URL parsing turns odd IPv4 spellings like
 * http://2130706433 or http://0x7f000001 into 127.0.0.1, so those are caught too.
 */
export function checkUrlShape(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new BlockedUrlError("Not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BlockedUrlError(`Scheme ${u.protocol} isn't allowed`);
  if (u.username || u.password) throw new BlockedUrlError("URLs with a username or password aren't allowed");
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, ""); // "localhost." is localhost
  if (!host) throw new BlockedUrlError("No hostname");
  if (host === "localhost" || /\.(localhost|local|internal)$/.test(host)) {
    throw new BlockedUrlError(`${host} is an internal hostname`);
  }
  if (isIP(host) && isBlockedAddress(host)) throw new BlockedUrlError(`${host} is a private address`);
  return host;
}

// [network, prefix length] pairs, IPv4.
const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. broadcast 255.255.255.255
];

/** True if a literal IPv4 or IPv6 address is private, loopback, link-local or otherwise not public. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, ""); // drop brackets and an IPv6 zone id
  const kind = isIP(ip);
  if (kind === 4) return isBlockedV4(v4ToInt(ip));
  if (kind === 6) return isBlockedV6(ip);
  return true; // not an address at all: refuse rather than guess
}

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function isBlockedV4(n: number): boolean {
  return BLOCKED_V4.some(([net, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) === Math.floor(v4ToInt(net) / size);
  });
}

function isBlockedV6(ip: string): boolean {
  const h = expandV6(ip);
  if (!h) return true;
  const zeros = (from: number, to: number) => h.slice(from, to).every((x) => x === 0);
  const embeddedV4 = h[6] * 65536 + h[7];
  if (zeros(0, 8)) return true; // ::
  if (zeros(0, 7) && h[7] === 1) return true; // ::1
  if (zeros(0, 5) && h[5] === 0xffff) return isBlockedV4(embeddedV4); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeros(0, 6)) return true; // ::a.b.c.d (deprecated IPv4-compatible)
  if (h[0] === 0x64 && h[1] === 0xff9b && zeros(2, 6)) return isBlockedV4(embeddedV4); // 64:ff9b::/96 (NAT64)
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** An IPv6 address as its 8 16-bit groups, or null if it doesn't parse. */
function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  // A trailing dotted IPv4 part ("::ffff:1.2.3.4") becomes two hex groups.
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = v4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const [head, tail, ...rest] = s.split("::");
  if (rest.length) return null;
  const parse = (part: string | undefined) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const a = parse(head);
  const b = parse(tail);
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  const groups = [...a, ...Array<number>(Math.max(fill, 0)).fill(0), ...b];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Rejects as soon as the signal aborts (DNS lookups can't be cancelled themselves). */
function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
