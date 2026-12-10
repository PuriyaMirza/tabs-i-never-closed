// Run with: npm test
// No real network: DNS and fetch are stubs throughout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockedUrlError, assertPublicUrl, checkUrlShape, isBlockedAddress, safeFetch, type Lookup } from "./safe-fetch.ts";

const publicDns: Lookup = async () => ["93.184.215.14"];
const noDns: Lookup = async () => {
  throw new Error("DNS should not be called");
};

async function assertBlocked(url: string, lookup: Lookup = noDns) {
  await assert.rejects(assertPublicUrl(url, lookup), BlockedUrlError, url);
}

test("refuses schemes other than http(s), and URLs with credentials", async () => {
  for (const url of ["file:///etc/passwd", "ftp://example.com/a", "gopher://example.com", "data:text/html,hi", "javascript:alert(1)", "not a url"]) {
    await assertBlocked(url);
  }
  await assertBlocked("https://user:pass@example.com/");
  await assertBlocked("https://user@example.com/");
});

test("refuses internal hostnames", async () => {
  for (const url of [
    "http://localhost/",
    "http://LOCALHOST:3000/",
    "http://localhost./",
    "http://app.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/computeMetadata/v1/",
  ]) {
    await assertBlocked(url);
  }
});

test("refuses private and reserved IPv4 literals", async () => {
  for (const url of [
    "http://0.0.0.0/",
    "http://10.1.2.3/",
    "http://100.64.0.1/",
    "http://127.0.0.1:8080/",
    "http://169.254.169.254/latest/meta-data/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.1/",
    "http://198.18.0.1/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    "http://255.255.255.255/",
  ]) {
    await assertBlocked(url);
  }
});

test("refuses decimal, hex, octal and short IPv4 spellings (URL parsing normalises them)", async () => {
  for (const url of ["http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/", "http://0xa9fea9fe/"]) {
    assert.throws(() => checkUrlShape(url), BlockedUrlError, url);
  }
});

test("refuses private IPv6 literals, including IPv4-mapped ones", async () => {
  for (const url of [
    "http://[::1]/",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://[fe80::1]/",
    "http://[ff02::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[0:0:0:0:0:ffff:10.0.0.1]/",
  ]) {
    await assertBlocked(url);
  }
});

test("allows public addresses near the blocked ranges", () => {
  for (const ip of ["8.8.8.8", "172.15.255.255", "172.32.0.1", "100.128.0.1", "169.253.255.255", "198.20.0.1", "223.255.255.255", "2606:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("refuses a public-looking hostname that resolves to a private address", async () => {
  await assertBlocked("https://sneaky.example.com/", async () => ["10.0.0.5"]);
  // ANY bad address is enough, even next to a public one.
  await assertBlocked("https://sneaky.example.com/", async () => ["93.184.215.14", "::1"]);
  await assertBlocked("https://sneaky.example.com/", async () => ["::ffff:127.0.0.1"]);
  // A name that doesn't resolve is refused too (it couldn't be fetched anyway).
  await assertBlocked("https://nope.example.com/", async () => {
    throw new Error("ENOTFOUND");
  });
});

test("allows a normal public URL and passes the request through unchanged", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("<title>Hi</title>", { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const looked: string[] = [];
  const res = await safeFetch("https://example.com/article", { headers: { accept: "text/html" } }, {
    lookup: async (host) => {
      looked.push(host);
      return ["93.184.215.14"];
    },
    fetchImpl,
  });
  assert.equal(await res.text(), "<title>Hi</title>");
  assert.deepEqual(looked, ["example.com"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.com/article");
  assert.equal(calls[0].init.redirect, "manual");
  assert.deepEqual(calls[0].init.headers, { accept: "text/html" });
});

test("follows public redirects itself, resolving relative Locations", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    if (url === "https://example.com/a") return new Response(null, { status: 301, headers: { location: "/b" } });
    if (url === "https://example.com/b") return new Response(null, { status: 302, headers: { location: "https://www.example.org/c" } });
    return new Response("done", { status: 200 });
  }) as typeof fetch;
  const res = await safeFetch("https://example.com/a", {}, { lookup: publicDns, fetchImpl });
  assert.equal(await res.text(), "done");
  assert.deepEqual(urls, ["https://example.com/a", "https://example.com/b", "https://www.example.org/c"]);
});

test("refuses a redirect to a private address, without fetching it", async () => {
  for (const location of ["http://169.254.169.254/latest/meta-data/", "http://localhost:3000/", "http://2130706433/", "http://internal.example.com/"]) {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(null, { status: 302, headers: { location } });
    }) as typeof fetch;
    const lookup: Lookup = async (host) => (host === "internal.example.com" ? ["192.168.0.10"] : ["93.184.215.14"]);
    await assert.rejects(safeFetch("https://example.com/go", {}, { lookup, fetchImpl }), BlockedUrlError, location);
    assert.deepEqual(urls, ["https://example.com/go"], location);
  }
});

test("stops after 5 redirects", async () => {
  let n = 0;
  const fetchImpl = (async () => new Response(null, { status: 302, headers: { location: `/hop${++n}` } })) as typeof fetch;
  await assert.rejects(safeFetch("https://example.com/", {}, { lookup: publicDns, fetchImpl }), BlockedUrlError);
  assert.equal(n, 6); // the first request plus 5 followed hops
});

test("followRedirects: false returns the redirect itself", async () => {
  const fetchImpl = (async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } })) as typeof fetch;
  const res = await safeFetch("https://www.reddit.com/r/x/s/abc", {}, { lookup: publicDns, fetchImpl, followRedirects: false });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "http://127.0.0.1/");
});

test("never calls fetch for a blocked first URL", async () => {
  let called = 0;
  const fetchImpl = (async () => {
    called++;
    return new Response("x");
  }) as typeof fetch;
  await assert.rejects(safeFetch("http://[::ffff:7f00:1]/", {}, { lookup: noDns, fetchImpl }), BlockedUrlError);
  assert.equal(called, 0);
});
