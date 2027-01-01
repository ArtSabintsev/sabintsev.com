/**
 * Edge helpers for agent discovery and security headers on sabintsev.com (GitHub Pages origin).
 * - Link response headers (RFC 8288 / RFC 9727)
 * - Accept: text/markdown negotiation -> /index.md (with token-exact Vary: Accept)
 * - Correct Content-Type for /.well-known/api-catalog and *.md (2xx only)
 * - Security headers (CSP for HTML, Permissions-Policy, nosniff, Referrer-Policy)
 */

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'sha256-kOq4EBe25uWdRlSOdyGsdNQwbNpnyqppw1kpMsQIM7A='",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");

function linkHeader(pathname, { preloadHints = false } = {}) {
  const md = markdownAsset(pathname);
  const links = [];
  if (preloadHints && isHomepage(pathname)) {
    links.push('</fonts/plus-jakarta-sans-latin.woff2>; rel="preload"; as="font"; type="font/woff2"; crossorigin');
  }
  links.push(
    '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
    '</llms.txt>; rel="alternate"; type="text/plain"; title="LLM summary"',
    '</llms-full.txt>; rel="alternate"; type="text/plain"; title="LLM full summary"',
    '</ai.txt>; rel="alternate"; type="text/plain"; title="AI usage guidance"'
  );
  if (md) {
    links.push(`<${md}>; rel="alternate"; type="text/markdown"; title="Markdown"`);
  }
  links.push(
    '</.well-known/agent-skills/index.json>; rel="describedby"; type="application/json"; title="Agent Skills"',
    '</auth.md>; rel="describedby"; type="text/markdown"; title="auth.md"',
    '</sitemap.xml>; rel="describedby"; type="application/xml"; title="Sitemap"'
  );
  return links.join(", ");
}

function appendVary(headers, token) {
  const vary = headers.get("Vary");
  if (!vary) {
    headers.set("Vary", token);
    return;
  }
  const tokens = vary.split(",").map((v) => v.trim().toLowerCase());
  if (!tokens.includes(token.toLowerCase())) {
    headers.set("Vary", `${vary}, ${token}`);
  }
}

function shouldAttachDiscoveryLinks(response) {
  if (response.status < 200 || response.status >= 300) return false;
  const ct = (response.headers.get("Content-Type") || "").toLowerCase();
  return ct.startsWith("text/") || ct.includes("json") || ct.includes("xml");
}

function wantsMarkdown(request) {
  const accept = request.headers.get("Accept") || "";
  const parts = accept.split(",").map((p) => p.trim().toLowerCase());
  let md = -1;
  let html = -1;
  let wildcard = -1;
  for (const part of parts) {
    if (!part) continue;
    const [type, ...params] = part.split(";").map((s) => s.trim());
    let q = 1;
    for (const param of params) {
      if (param.startsWith("q=")) {
        const raw = param.slice(2).trim();
        if (raw !== "") {
          const n = Number(raw);
          if (!Number.isNaN(n) && n >= 0 && n <= 1) q = n;
        }
      }
    }
    if (type === "text/markdown" || type === "text/x-markdown") {
      md = Math.max(md, q);
    } else if (type === "text/html") {
      html = Math.max(html, q);
    } else if (type === "text/*" || type === "*/*") {
      wildcard = Math.max(wildcard, q);
    }
  }
  if (md <= 0) return false;
  const htmlWeight = html >= 0 ? html : wildcard;
  if (htmlWeight < 0) return true;
  return md >= htmlWeight;
}

function isHomepage(pathname) {
  return pathname === "/" || pathname === "" || pathname === "/index.html";
}

function markdownAsset(pathname) {
  if (isHomepage(pathname)) return "/index.md";
  return null;
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

function applySecurityHeaders(headers, isHtml) {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  headers.delete("Expect-CT");
  headers.delete("X-XSS-Protection");
  if (isHtml) {
    headers.set("Content-Security-Policy", HTML_CSP);
  }
}

function withAgentHeaders(headers, { contentType, markdownTokens, link } = {}) {
  const next = new Headers(headers);
  next.set("x-sabintsev-agent-edge", "1");

  if (link) {
    const existing = next.get("Link");
    if (!existing || !existing.includes('rel="api-catalog"')) {
      next.set("Link", existing ? `${existing}, ${link}` : link);
    }
  }

  if (contentType) {
    next.set("Content-Type", contentType);
  }
  if (markdownTokens != null) {
    next.set("x-markdown-tokens", String(markdownTokens));
    appendVary(next, "Accept");
  }

  if (contentType || markdownTokens != null) {
    next.delete("Content-Length");
    next.delete("Content-Encoding");
    next.delete("ETag");
    next.delete("Last-Modified");
  }

  return next;
}

const STATIC_ASSET_RE = /\.(?:avif|webp|jpe?g|png|gif|svg|ico|woff2?|css|js)$/i;

function isStaticAssetPath(pathname) {
  return STATIC_ASSET_RE.test(pathname);
}

function edgeCacheControl(pathname) {
  if (pathname.startsWith("/fonts/") && pathname.endsWith(".woff2")) {
    return "public, max-age=31536000, immutable";
  }
  if (isStaticAssetPath(pathname)) {
    return "public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800";
  }
  return "public, max-age=300, s-maxage=600, stale-while-revalidate=86400";
}

function edgeCacheKey(url, variant) {
  const keyUrl = new URL(url.toString());
  if (variant) keyUrl.searchParams.set("__edge_variant", variant);
  return new Request(keyUrl.toString(), { method: "GET" });
}

function putInEdgeCache(cache, key, response, ctx) {
  if (!cache || !key || !response || response.status !== 200) return;
  // Cloudflare Cache API ignores/skips entries with Vary: Accept; since cacheKey
  // already partitions variants (?__edge_variant=html|md), strip Vary on the
  // stored copy and re-attach Vary: Accept when serving homepage responses.
  const storeHeaders = new Headers(response.headers);
  storeHeaders.delete("Vary");
  const storable = new Response(response.clone().body, {
    status: response.status,
    statusText: response.statusText,
    headers: storeHeaders,
  });
  const p = cache.put(key, storable).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(p);
  }
}

/**
 * Fetch the zone origin (GitHub Pages). Same-zone Worker subrequests go to
 * origin rather than re-entering this script.
 */
function fetchOrigin(url, init = {}) {
  return fetch(url, {
    ...init,
    redirect: init.redirect ?? "manual",
  });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const isRead = request.method === "GET" || request.method === "HEAD";
      const mdAsset = isRead ? markdownAsset(url.pathname) : null;
      const negotiateMd = Boolean(mdAsset && wantsMarkdown(request));
      const edgeCache = isRead && typeof caches !== "undefined" ? caches.default : null;
      const cacheVariant = isHomepage(url.pathname) ? (negotiateMd ? "md-v2" : "html-v2") : "";
      const cacheKey = edgeCache ? edgeCacheKey(url, cacheVariant) : null;

      // Serve warm GET/HEAD hits directly from Cloudflare's edge cache instead of
      // paying a ~150-200 ms origin round-trip to GitHub Pages on every request.
      if (edgeCache && cacheKey) {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const hitHeaders = new Headers(cached.headers);
          hitHeaders.set("x-sabintsev-edge-cache", "HIT");
          if (isHomepage(url.pathname)) appendVary(hitHeaders, "Accept");
          return new Response(request.method === "HEAD" ? null : cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers: hitHeaders,
          });
        }
      }

      // Markdown for Agents: homepage (GET and HEAD)
      if (negotiateMd) {
        const mdUrl = new URL(mdAsset, url.origin).toString();
        const mdRes = await fetchOrigin(mdUrl, {
          method: "GET",
          headers: {
            Accept: "*/*",
            "User-Agent": "sabintsev-agent-edge",
          },
          cf: { cacheEverything: true, cacheTtl: 600 },
        });

        if (mdRes.ok) {
          const body = await mdRes.text();
          if (
            body &&
            !body.trimStart().toLowerCase().startsWith("<!doctype") &&
            !body.trimStart().toLowerCase().startsWith("<html")
          ) {
            const headers = withAgentHeaders(mdRes.headers, {
              contentType: "text/markdown; charset=utf-8",
              markdownTokens: estimateTokens(body),
              link: linkHeader(url.pathname),
            });
            const bytes = new TextEncoder().encode(body).byteLength;
            headers.set("Content-Length", String(bytes));
            headers.set("Cache-Control", edgeCacheControl(url.pathname));
            headers.set("x-sabintsev-edge-cache", "MISS");
            applySecurityHeaders(headers, false);
            const fullRes = new Response(body, { status: 200, headers });
            putInEdgeCache(edgeCache, cacheKey, fullRes, ctx);
            if (request.method === "HEAD") {
              return new Response(null, { status: 200, headers });
            }
            return fullRes;
          }
        }
        // Fall through to HTML if markdown is unavailable
      }

      const originHeaders = new Headers(request.headers);
      // Avoid upstream conditional 304 on edge-cache population so we store a 200.
      if (edgeCache && isRead) {
        originHeaders.delete("If-None-Match");
        originHeaders.delete("If-Modified-Since");
      }
      const response = await fetchOrigin(request.url, {
        method: isRead ? "GET" : request.method,
        headers: originHeaders,
        body: isRead ? undefined : request.body,
        cf: isRead
          ? { cacheEverything: true, cacheTtl: isStaticAssetPath(url.pathname) ? 604800 : 600 }
          : undefined,
      });

      const respCt = (response.headers.get("Content-Type") || "").toLowerCase();
      const headers = withAgentHeaders(response.headers, {
        link: shouldAttachDiscoveryLinks(response)
          ? linkHeader(url.pathname, { preloadHints: respCt.includes("text/html") })
          : undefined,
      });

      if (response.ok) {
        if (url.pathname === "/.well-known/api-catalog") {
          headers.set(
            "Content-Type",
            'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"'
          );
        } else if (url.pathname.endsWith(".avif")) {
          headers.set("Content-Type", "image/avif");
        } else if (url.pathname.endsWith(".woff2")) {
          headers.set("Content-Type", "font/woff2");
        } else if (url.pathname === "/index.md" || url.pathname.endsWith(".md")) {
          const ct = headers.get("Content-Type") || "";
          if (!ct.includes("markdown") && !ct.includes("text/plain")) {
            headers.set("Content-Type", "text/markdown; charset=utf-8");
          }
        }
        if (isRead) {
          headers.set("Cache-Control", edgeCacheControl(url.pathname));
          headers.set("x-sabintsev-edge-cache", "MISS");
        }
      }

      // Separate HTML vs markdown variants of /
      if (isHomepage(url.pathname)) {
        appendVary(headers, "Accept");
      }

      const finalCt = (headers.get("Content-Type") || "").toLowerCase();
      applySecurityHeaders(headers, finalCt.includes("text/html"));

      const fullRes = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
      if (isRead && response.status === 200) {
        putInEdgeCache(edgeCache, cacheKey, fullRes, ctx);
      }
      if (request.method === "HEAD") {
        if (fullRes.body) {
          try { await fullRes.body.cancel(); } catch {}
        }
        return new Response(null, {
          status: fullRes.status,
          statusText: fullRes.statusText,
          headers,
        });
      }
      return fullRes;
    } catch (err) {
      console.error("sabintsev agent-edge error:", err);
      return new Response("Bad Gateway", {
        status: 502,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-sabintsev-agent-edge": "error",
        },
      });
    }
  },
};
