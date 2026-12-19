const production = "syu-taxi.singhic.xyz";
const staging = "syu-taxi-check.singhic.xyz";

// Cloudflare's GCP binding supplies Host and X-Serverless-Authorization.
// Never copy caller-supplied credentials or forwarding headers into that hop.
const passThrough = [
  "accept",
  "accept-language",
  "content-type",
  "cookie",
  "origin",
  "sec-fetch-site",
  "user-agent",
  "x-xsrf-token",
  "x-csrf-token",
  "rsc",
  "next-url",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "range",
];

function stop(status) {
  const headers = { "cache-control": "no-store" };
  if (status === 429) headers["retry-after"] = "60";
  return new Response(null, { status, headers });
}

// Normalize IP literals so equivalent IPv6 addresses share a rate-limit bucket.
function clientIP(value) {
  if (!value || value.length > 45) return null;
  try {
    if (value.includes(":") && /^[a-f\d:.]+$/i.test(value)) {
      return new URL(`https://[${value}]`).hostname.slice(1, -1);
    }
    if (
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) &&
      new URL(`https://${value}`).hostname === value
    ) {
      return value;
    }
  } catch {
    return null;
  }
  return null;
}

async function checkLimit(request, limiter) {
  // Only the address supplied by Cloudflare may select the rate-limit bucket.
  const ip = clientIP(request.headers.get("cf-connecting-ip"));
  if (!ip) return stop(503);
  try {
    const { success } = await limiter.limit({ key: ip });
    if (success !== true) return stop(success === false ? 429 : 503);
  } catch {
    return stop(503);
  }
}

const worker = {
  async fetch(request, env) {
    const { PUBLIC_HOST, RUN_ORIGIN } = env;
    if (
      ![production, staging].includes(PUBLIC_HOST) ||
      !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/.test(RUN_ORIGIN) ||
      RUN_ORIGIN.includes("---")
    )
      return stop(503);

    const url = new URL(request.url);
    const host = request.headers.get("host");
    if (
      url.host !== PUBLIC_HOST ||
      (host !== null && host.toLowerCase() !== PUBLIC_HOST)
    )
      return stop(403);

    const read = request.method === "GET" || request.method === "HEAD";
    if (url.protocol !== "https:") {
      if (url.protocol !== "http:" || !read) return stop(403);
      url.protocol = "https:";
      return Response.redirect(url.href, 308);
    }

    // Staging talks to the existing API. Block writes before resolving any route.
    if (!read && PUBLIC_HOST === staging) return stop(405);
    let path;
    try {
      path = decodeURIComponent(url.pathname).replaceAll("\\", "/");
    } catch {
      return stop(400);
    }
    const api = /^\/+(?:api|logout)(?:\/|$)/i.test(path);
    if (api) {
      const denied = await checkLimit(request, env.API_LIMIT);
      if (denied) return denied;
      // Same limiter as the API, without touching Cloud Run or the backend.
      if (path === "/api/__edge-check") return stop(404);
    }

    if (!read) {
      if (!api || !["POST", "PATCH", "DELETE"].includes(request.method))
        return stop(405);
      const site = request.headers.get("sec-fetch-site");
      if (
        request.headers.get("origin") !== url.origin ||
        (site && site !== "same-origin")
      )
        return stop(403);
    }

    const headers = new Headers();
    for (const name of passThrough) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    try {
      // Concatenate the absolute path so a leading // cannot change the origin.
      const response = await env.TAXI_RUN.fetch(
        RUN_ORIGIN + url.pathname + url.search,
        {
          method: request.method,
          body: request.body,
          headers,
          redirect: "manual",
          ...(api ? { cache: "no-store" } : {}),
        },
      );
      if (!api) return response;
      // Preserve each Set-Cookie header, including on Spring's logout redirect.
      const result = new Response(response.body, response);
      result.headers.set("cache-control", "private, no-store");
      result.headers.delete("cdn-cache-control");
      result.headers.delete("cloudflare-cdn-cache-control");
      return result;
    } catch {
      return stop(502);
    }
  },
};
export default worker;
