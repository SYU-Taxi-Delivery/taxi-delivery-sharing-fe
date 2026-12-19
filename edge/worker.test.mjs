// @vitest-environment node
import assert from "node:assert/strict";
import worker from "./worker.mjs";

const { test } = process.env.VITEST
  ? await import("vitest")
  : await import("node:test");
const production = "syu-taxi.singhic.xyz";
const staging = "syu-taxi-check.singhic.xyz";
const origin = "https://" + production;
const cloudRun = "https://syu-taxi-123456789.asia-northeast3.run.app";

function setup(host = production, respond = () => new Response("OK")) {
  const upstream = [];
  const buckets = [];
  const env = {
    PUBLIC_HOST: host,
    RUN_ORIGIN: cloudRun,
    TAXI_RUN: {
      fetch(url, init) {
        upstream.push({ url, ...init });
        return respond();
      },
    },
    API_LIMIT: {
      limit({ key }) {
        buckets.push(key);
        return { success: true };
      },
    },
  };

  function send(path, { headers, ...init } = {}) {
    const request = new Request("https://" + host + path, {
      ...init,
      headers: { "cf-connecting-ip": "192.0.2.10", ...headers },
    });
    return worker.fetch(request, env);
  }
  return { env, upstream, buckets, send };
}

test("rejects other hosts, mismatched Host headers and unsafe Cloud Run targets", async () => {
  const { env, upstream, send } = setup();
  assert.equal(
    (await worker.fetch(new Request("https://" + staging), env)).status,
    403,
  );
  assert.equal(
    (await send("/", { headers: { host: "other.test" } })).status,
    403,
  );
  assert.equal((await setup("other.test").send("/")).status, 503);
  for (const target of [
    "http://taxi.region.run.app",
    "https://other.test",
    cloudRun + "/path",
    "https://test---taxi.region.run.app",
  ]) {
    env.RUN_ORIGIN = target;
    assert.equal((await send("/")).status, 503);
  }
  assert.equal(upstream.length, 0);
});

test("redirects HTTP reads without forwarding insecure writes", async () => {
  const { env, upstream } = setup();
  const insecure = "http://" + production + "/login?a=1";
  const redirect = await worker.fetch(new Request(insecure), env);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), origin + "/login?a=1");
  assert.equal(
    (await worker.fetch(new Request(insecure, { method: "POST" }), env)).status,
    403,
  );
  assert.equal(upstream.length, 0);
});

test("keeps Next.js navigation, asset caching and a fixed upstream authority", async () => {
  const { send, upstream, buckets } = setup(
    production,
    () =>
      new Response(null, {
        headers: { "cache-control": "public, max-age=300" },
      }),
  );
  const headers = {
    rsc: "1",
    "next-url": "/login",
    "next-router-state-tree": "%5B%5D",
    "next-router-prefetch": "1",
    "next-router-segment-prefetch": "/_tree",
    "if-none-match": '"v1"',
  };
  const response = await send("//other.test/feed?_rsc=1", { headers });
  assert.equal(upstream[0].url, cloudRun + "//other.test/feed?_rsc=1");
  for (const [name, value] of Object.entries(headers))
    assert.equal(upstream[0].headers.get(name), value);
  assert.equal(response.headers.get("cache-control"), "public, max-age=300");
  assert.equal(buckets.length, 0);
});

test("production writes pass session and CSRF headers without caller-supplied credentials or proxy headers", async () => {
  const { send, upstream, buckets } = setup();
  const allowed = {
    origin,
    cookie: "JSESSIONID=test; XSRF-TOKEN=token",
    "x-xsrf-token": "token",
    "x-csrf-token": "token",
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
  };
  const forged = [
    "authorization",
    "x-serverless-authorization",
    "proxy-authorization",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "x-middleware-subrequest",
    "x-original-url",
  ];
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const response = await send("/api/posts/1?a=a%2Bb", {
      method,
      body: "{}",
      headers: {
        ...allowed,
        host: production,
        ...Object.fromEntries(forged.map((name) => [name, "bad"])),
      },
    });
    assert.equal(response.status, 200);
    const hop = upstream.at(-1);
    assert.equal(hop.url, cloudRun + "/api/posts/1?a=a%2Bb");
    assert.equal(hop.method, method);
    assert.equal(hop.redirect, "manual");
    assert.equal(hop.cache, "no-store");
    assert.equal(await new Response(hop.body).text(), "{}");
    for (const [name, value] of Object.entries(allowed))
      assert.equal(hop.headers.get(name), value);
    for (const name of [...forged, "host", "cf-connecting-ip"])
      assert.equal(hop.headers.has(name), false);
    assert.equal(buckets.at(-1), "192.0.2.10");
  }
});

test("rejects writes from other origins and unsupported methods", async () => {
  const { send, upstream } = setup();
  for (const headers of [
    {},
    { origin: "null" },
    { origin: "https://other.test" },
    { origin, "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal(
      (await send("/api/posts", { method: "POST", headers })).status,
      403,
    );
  }
  assert.equal(
    (await send("/api/posts", { method: "PUT", headers: { origin } })).status,
    405,
  );
  assert.equal(
    (await send("/feed", { method: "POST", headers: { origin } })).status,
    405,
  );
  assert.equal(upstream.length, 0);
});

test("staging allows reads but no writes to any path, including encoded API paths", async () => {
  const { send, upstream } = setup(staging);
  for (const path of ["/api/auth/login", "/logout", "/%61pi/posts", "/feed"]) {
    for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
      const response = await send(path, {
        method,
        headers: { origin: "https://" + staging },
      });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
  assert.equal(upstream.length, 0);
  for (const method of ["GET", "HEAD"]) {
    const response = await send("/api/users/me", { method });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(upstream.at(-1).method, method);
  }
});

test("logout preserves Spring redirects, individual Set-Cookie values and disables CDN caching", async () => {
  const cookies = [
    "JSESSIONID=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly",
    "XSRF-TOKEN=; Max-Age=0; Path=/",
  ];
  const { send, upstream, buckets } = setup(
    production,
    () =>
      new Response(null, {
        status: 302,
        headers: [
          ["location", "/login?logout"],
          ["cache-control", "public"],
          ["cdn-cache-control", "public"],
          ["cloudflare-cdn-cache-control", "public"],
          ...cookies.map((value) => ["set-cookie", value]),
        ],
      }),
  );
  const response = await send("/logout", {
    method: "POST",
    headers: { origin },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/login?logout");
  assert.deepEqual(response.headers.getSetCookie(), cookies);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.has("cdn-cache-control"), false);
  assert.equal(response.headers.has("cloudflare-cdn-cache-control"), false);
  assert.equal(upstream[0].redirect, "manual");
  assert.equal(upstream[0].cache, "no-store");
  assert.equal(buckets.length, 1);
});

test("the edge check uses the API IP limiter and never reaches Cloud Run", async () => {
  const { env, send, upstream, buckets } = setup();
  const ok = await send("/api/__edge-check?probe=1", {
    headers: {
      "cf-connecting-ip": "2001:0db8::1",
      "x-forwarded-for": "192.0.2.100",
    },
  });
  assert.equal(ok.status, 404);
  assert.equal(await ok.text(), "");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(buckets, ["2001:db8::1"]);
  env.API_LIMIT.limit = () => ({ success: false });
  for (const path of [
    "/api/__edge-check",
    "/api/users/me",
    "/%61pi%2Fposts",
    "/logout",
  ]) {
    const denied = await send(path);
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get("retry-after"), "60");
    assert.equal(denied.headers.get("cache-control"), "no-store");
  }
  assert.equal(upstream.length, 0);
});

test("fails closed on malformed paths, bad IPs, failed limiter or binding", async () => {
  const { env, send, upstream, buckets } = setup();
  assert.equal((await send("/api/%")).status, 400);
  for (const ip of [
    "",
    "999.999.999.999",
    "::1:2::3",
    "192.0.2.1, 192.0.2.2",
  ]) {
    assert.equal(
      (
        await send("/api/posts", {
          headers: { "cf-connecting-ip": ip, "x-forwarded-for": "192.0.2.1" },
        })
      ).status,
      503,
    );
  }
  assert.equal(buckets.length, 0);
  env.API_LIMIT.limit = () => ({});
  assert.equal((await send("/api/posts")).status, 503);
  delete env.API_LIMIT;
  assert.equal((await send("/api/posts")).status, 503);
  assert.equal(upstream.length, 0);
  delete env.TAXI_RUN;
  const response = await send("/login");
  assert.equal(response.status, 502);
  assert.equal(await response.text(), "");
});
