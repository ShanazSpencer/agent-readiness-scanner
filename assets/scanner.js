/* =====================================================
   Agent Readiness Scanner — Logic
   Runs 14 checks via a public CORS proxy, scores them
   0–100 across 4 categories, renders results.

   NOTE for production deployment:
   ──────────────────────────────
   The public CORS proxy is fine for a v1 / demo, but
   it's rate-limited and beyond your control. For
   production move fetches server-side via a Cloudflare
   Worker, Vercel Edge Function, or your own endpoint.
   ===================================================== */

const PROXY = "/.netlify/functions/proxy?url=";

/* ---------- Check definitions ---------- */
const CHECKS = [
  // Discoverability — 25 pts
  { id: "robots",     cat: "discoverability", weight: 6,  label: "robots.txt present",                  hint: "Agents respect robots — missing = invisible by default." },
  { id: "bots",       cat: "discoverability", weight: 8,  label: "AI bot policy declared",              hint: "Explicit GPTBot / ClaudeBot / PerplexityBot rules." },
  { id: "llmstxt",    cat: "discoverability", weight: 0,  label: "llms.txt file (not scored)",           hint: "Optional. Google says its AI search does not need one, so it never changes your score." },
  { id: "sitemap",    cat: "discoverability", weight: 5,  label: "sitemap.xml",                         hint: "Lets agents index everything you offer." },

  // Structured data — 25 pts
  { id: "jsonld",     cat: "structured",      weight: 10, label: "JSON-LD schema.org markup",           hint: "Machine-readable identity for your business." },
  { id: "ogmeta",     cat: "structured",      weight: 5,  label: "Open Graph metadata",                 hint: "Basic preview signals agents still fall back to." },
  { id: "orgschema",  cat: "structured",      weight: 5,  label: "Organization / LocalBusiness schema", hint: "Tells agents what kind of entity you are." },
  { id: "productsch", cat: "structured",      weight: 5,  label: "Product / Offer schema",              hint: "Required for agents to compare and cite your offerings." },

  // Agent access — 25 pts
  { id: "mcp",        cat: "access",          weight: 12, label: "MCP server endpoint",                 hint: "Model Context Protocol — how agents query you directly. Almost nobody has this yet." },
  { id: "openapi",    cat: "access",          weight: 7,  label: "Public API / OpenAPI spec",           hint: "Agents prefer APIs over scraping HTML." },
  { id: "wellknown",  cat: "access",          weight: 6,  label: ".well-known surfaces",                hint: "Standard discovery endpoints: api-catalog, agent, ai-plugin." },

  // Transaction readiness — 25 pts
  { id: "pricing",    cat: "transaction",     weight: 9,  label: "Machine-readable pricing",            hint: "Schema with priceSpecification or product feed." },
  { id: "feed",       cat: "transaction",     weight: 8,  label: "Product / services feed",             hint: "products.json, RSS, or similar structured catalogue." },
  { id: "oauth",      cat: "transaction",     weight: 8,  label: "Agent auth (OAuth / ACP hints)",     hint: "OAuth discovery + Agentic Commerce Protocol signals." },
];

const CATEGORIES = {
  discoverability: { label: "Discoverability", blurb: "Can agents find you?" },
  structured:      { label: "Structured data", blurb: "Can they read you?" },
  access:          { label: "Agent access",    blurb: "Can they query you?" },
  transaction:     { label: "Transaction",     blurb: "Can they buy?" },
};

/* ---------- Utility: fetch via proxy with timeout ----------
   Returns { ok, status, text, reason } where reason is one of:
     "ok"            — 2xx response from upstream
     "http_error"    — 4xx/5xx from upstream (resource doesn't exist / blocked)
     "rate_limited"  — 429
     "proxy_error"   — 502/504 from our function (couldn't reach upstream)
     "timeout"       — request aborted at timeoutMs
     "network_error" — fetch threw before getting a response
   Callers map http_error → fail and the rest → unknown.
*/
async function safeFetch(url, timeoutMs = 7000) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(PROXY + encodeURIComponent(url), { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const text = await r.text();
      return { ok: true, status: r.status, text, reason: "ok" };
    }
    if (r.status === 429) {
      return { ok: false, status: r.status, text: "", reason: "rate_limited" };
    }
    if (r.status === 502 || r.status === 504) {
      return { ok: false, status: r.status, text: "", reason: "proxy_error" };
    }
    return { ok: false, status: r.status, text: "", reason: "http_error" };
  } catch (e) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      return { ok: false, status: 0, text: "", reason: "timeout", err: e.message };
    }
    return { ok: false, status: 0, text: "", reason: "network_error", err: e.message };
  }
}

function isProxyError(reason) {
  return reason === "rate_limited"
      || reason === "proxy_error"
      || reason === "timeout"
      || reason === "network_error";
}

function proxyErrorDetail(reason, what) {
  const phrase = reason === "rate_limited"  ? "rate-limited"
              : reason === "proxy_error"    ? "proxy couldn't reach the site"
              : reason === "timeout"        ? "request timed out"
              :                               "network error reaching proxy";
  return `Couldn't ${what} — ${phrase}.`;
}

/* ---------- JSON-LD helpers: walk the parsed object tree ----------
   The old approach grepped the raw HTML for "@type": "Organization" and
   "price" strings. That gave ~15-25% false positives (matched any string
   containing the word "price") and missed array @type values like
   ["Organization","Corporation"]. These helpers parse properly and walk. */
function walkJsonLd(node, visitor) {
  if (Array.isArray(node)) {
    for (const item of node) walkJsonLd(item, visitor);
    return;
  }
  if (node && typeof node === "object") {
    visitor(node);
    for (const k of Object.keys(node)) walkJsonLd(node[k], visitor);
  }
}
function collectTypes(parsedBlocks) {
  const types = new Set();
  for (const b of parsedBlocks) {
    walkJsonLd(b, (obj) => {
      const t = obj["@type"];
      if (typeof t === "string") types.add(t.toLowerCase());
      else if (Array.isArray(t)) t.forEach(x => typeof x === "string" && types.add(x.toLowerCase()));
    });
  }
  return types;
}
function hasPriceKey(parsedBlocks) {
  let found = false;
  const priceKeys = new Set(["price","pricespecification","priceamount","pricecurrency"]);
  for (const b of parsedBlocks) {
    walkJsonLd(b, (obj) => {
      for (const k of Object.keys(obj)) {
        if (priceKeys.has(k.toLowerCase())) found = true;
      }
    });
  }
  return found;
}

/* ---------- Individual checks ---------- */
async function checkRobots(base) {
  const r = await safeFetch(base + "/robots.txt");
  if (isProxyError(r.reason)) {
    return {
      robots: { state: "unknown", detail: proxyErrorDetail(r.reason, "fetch /robots.txt") },
      bots:   { state: "unknown", detail: "Couldn't read robots.txt to check bot policy." },
    };
  }
  const out = {
    robots: { state: "fail", detail: "No robots.txt found." },
    bots:   { state: "fail", detail: "No AI bot policy detected." },
  };
  if (r.ok && r.text && r.text.length < 50000) {
    out.robots = { state: "pass", detail: "robots.txt served correctly." };
    const t = r.text.toLowerCase();
    const botAgents = [
      "gptbot", "claudebot", "perplexitybot", "google-extended",
      "anthropic-ai", "oai-searchbot", "chatgpt-user", "cohere-ai", "ccbot"
    ];
    const hits = botAgents.filter(b => t.includes(b));
    if (hits.length >= 3)      out.bots = { state: "pass", detail: `Declares policy for ${hits.length} AI bots (${hits.slice(0, 4).join(", ")}${hits.length > 4 ? ", …" : ""}).` };
    else if (hits.length >= 1) out.bots = { state: "warn", detail: `Only ${hits.length} AI bot(s) referenced (${hits.join(", ")}). Add the full major-bot list.` };
    else                       out.bots = { state: "fail", detail: "No explicit rules for GPTBot, ClaudeBot, PerplexityBot etc." };
  }
  return out;
}

async function checkLLMSTxt(base) {
  const r = await safeFetch(base + "/llms.txt");
  if (isProxyError(r.reason)) {
    return { state: "unknown", detail: proxyErrorDetail(r.reason, "fetch /llms.txt") };
  }
  if (r.ok && r.text && r.text.trim().length > 20 && !/<html/i.test(r.text)) {
    return { state: "info", detail: `llms.txt found (${r.text.length} bytes). Optional, so it does not change your score.` };
  }
  return { state: "info", detail: "No /llms.txt. That is fine: Google says its AI search does not use it, so it does not change your score." };
}

async function checkSitemap(base) {
  // Try canonical /sitemap.xml first
  const r = await safeFetch(base + "/sitemap.xml");
  if (isProxyError(r.reason)) {
    return { state: "unknown", detail: proxyErrorDetail(r.reason, "fetch /sitemap.xml") };
  }
  if (r.ok && /<urlset|<sitemapindex/i.test(r.text)) {
    const urls = (r.text.match(/<loc>/g) || []).length;
    return { state: "pass", detail: `sitemap.xml found (${urls} entries).` };
  }

  // WordPress / Yoast / RankMath fallback: /sitemap_index.xml
  const wp = await safeFetch(base + "/sitemap_index.xml");
  if (wp.ok && /<urlset|<sitemapindex/i.test(wp.text)) {
    const urls = (wp.text.match(/<loc>/g) || []).length;
    return { state: "pass", detail: `sitemap_index.xml found (${urls} entries) — WordPress / Yoast / RankMath style.` };
  }

  // Last-ditch: read Sitemap: directive from robots.txt
  const robots = await safeFetch(base + "/robots.txt");
  if (robots.ok && robots.text) {
    const m = robots.text.match(/^\s*Sitemap:\s*(\S+)/im);
    if (m && m[1]) {
      const sitemapUrl = m[1].trim();
      const sm = await safeFetch(sitemapUrl);
      if (sm.ok && /<urlset|<sitemapindex/i.test(sm.text)) {
        const urls = (sm.text.match(/<loc>/g) || []).length;
        return { state: "pass", detail: `Sitemap found via robots.txt Sitemap: directive (${urls} entries at ${sitemapUrl}).` };
      }
    }
  }

  return { state: "fail", detail: "No sitemap.xml, /sitemap_index.xml, or Sitemap: directive in robots.txt — agents can't enumerate your pages." };
}

async function checkHomepage(base) {
  const r = await safeFetch(base + "/");
  if (isProxyError(r.reason)) {
    const unk = (label) => ({ state: "unknown", detail: proxyErrorDetail(r.reason, `fetch homepage to check ${label}`) });
    return {
      out: {
        jsonld:     unk("JSON-LD"),
        ogmeta:     unk("Open Graph"),
        orgschema:  unk("Organization schema"),
        productsch: unk("Product schema"),
        pricing:    unk("pricing markup"),
      },
      raw: ""
    };
  }
  const out = {
    jsonld:     { state: "fail", detail: "No JSON-LD <script> tags found on homepage." },
    ogmeta:     { state: "fail", detail: "No Open Graph tags detected." },
    orgschema:  { state: "fail", detail: "No Organization / LocalBusiness schema present." },
    productsch: { state: "fail", detail: "No Product / Offer schema detected." },
    pricing:    { state: "fail", detail: "No machine-readable price markup on homepage." },
  };
  if (!r.ok || !r.text) return { out, raw: "" };
  const html = r.text;

  // JSON-LD — parse with DOMParser, walk parsed object tree.
  // Old regex approach had ~15-25% false positives on "price" and missed
  // array @type values like ["Organization","Corporation"].
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");
  const ldScripts = doc.querySelectorAll('script[type="application/ld+json"]');
  const parsedBlocks = [];
  let parseFailures = 0;
  ldScripts.forEach((s) => {
    try { parsedBlocks.push(JSON.parse(s.textContent)); }
    catch (e) { parseFailures++; }
  });

  if (ldScripts.length === 0) {
    out.jsonld = { state: "fail", detail: "No JSON-LD <script> tags found on homepage." };
  } else if (parsedBlocks.length === 0) {
    out.jsonld = { state: "warn", detail: `${ldScripts.length} JSON-LD block(s) found but all failed to parse — malformed.` };
  } else {
    let detail = `${parsedBlocks.length} valid JSON-LD block(s) detected`;
    if (parseFailures > 0) detail += ` (${parseFailures} block(s) failed to parse)`;
    out.jsonld = { state: "pass", detail: detail + "." };

    const types = collectTypes(parsedBlocks);
    const orgTypes = ["organization","localbusiness","corporation","store","professionalservice"];
    if (orgTypes.some(t => types.has(t))) {
      out.orgschema = { state: "pass", detail: "Organization-type entity declared." };
    } else {
      out.orgschema = { state: "warn", detail: "Schema present but no Organization / LocalBusiness @type." };
    }
    const productTypes = ["product","offer","service","softwareapplication"];
    if (productTypes.some(t => types.has(t))) {
      out.productsch = { state: "pass", detail: "Product / Offer / Service schema found." };
    }
    if (hasPriceKey(parsedBlocks)) {
      out.pricing = { state: "pass", detail: "Price markup found inside structured data." };
    }
  }

  // Open Graph
  const ogCount = (html.match(/property=["']og:/gi) || []).length;
  if (ogCount >= 4)       out.ogmeta = { state: "pass", detail: `${ogCount} Open Graph tags detected.` };
  else if (ogCount >= 1)  out.ogmeta = { state: "warn", detail: `Only ${ogCount} OG tag(s) — add og:title, og:description, og:image, og:type at minimum.` };

  return { out, raw: html };
}

async function checkMCP(base) {
  const candidates = ["/.well-known/mcp", "/.well-known/model-context-protocol", "/mcp", "/api/mcp"];
  let sawProxyError = false;
  for (const p of candidates) {
    const r = await safeFetch(base + p);
    if (isProxyError(r.reason)) { sawProxyError = true; continue; }
    if (r.ok && r.text && r.text.length > 0 && !/<html/i.test(r.text.slice(0, 200))) {
      return { state: "pass", detail: `MCP-style endpoint responded at ${p}.` };
    }
  }
  if (sawProxyError) {
    return { state: "unknown", detail: "Couldn't probe MCP endpoints — proxy error on one or more paths." };
  }
  return { state: "fail", detail: "No MCP endpoint detected. Few sites have one yet, so this is early-mover territory." };
}

async function checkOpenAPI(base) {
  const candidates = ["/openapi.json", "/swagger.json", "/api/openapi.json", "/.well-known/openapi"];
  let sawProxyError = false;
  for (const p of candidates) {
    const r = await safeFetch(base + p);
    if (isProxyError(r.reason)) { sawProxyError = true; continue; }
    if (r.ok && /"openapi"|"swagger"/i.test(r.text)) {
      return { state: "pass", detail: `OpenAPI spec found at ${p}.` };
    }
  }
  if (sawProxyError) {
    return { state: "unknown", detail: "Couldn't probe OpenAPI endpoints — proxy error on one or more paths." };
  }
  return { state: "fail", detail: "No public OpenAPI / Swagger spec detected." };
}

async function checkWellKnown(base) {
  const candidates = ["/.well-known/ai-plugin.json", "/.well-known/api-catalog", "/.well-known/agent"];
  const hits = [];
  let sawProxyError = false;
  for (const p of candidates) {
    const r = await safeFetch(base + p);
    if (isProxyError(r.reason)) { sawProxyError = true; continue; }
    if (r.ok && r.text && r.text.length > 5 && !/<html/i.test(r.text.slice(0, 200))) {
      hits.push(p);
    }
  }
  if (hits.length >= 2) return { state: "pass", detail: `${hits.length} .well-known surfaces responding (${hits.join(", ")}).` };
  if (hits.length === 1) return { state: "warn", detail: `Only 1 .well-known endpoint detected (${hits[0]}). Add the others.` };
  if (sawProxyError) {
    return { state: "unknown", detail: "Couldn't probe .well-known endpoints — proxy error on one or more paths." };
  }
  return { state: "fail", detail: "No .well-known discovery surfaces exposed." };
}

async function checkProductFeed(base) {
  const candidates = ["/products.json", "/feed", "/feed.xml", "/rss", "/products.xml"];
  let sawProxyError = false;
  for (const p of candidates) {
    const r = await safeFetch(base + p);
    if (isProxyError(r.reason)) { sawProxyError = true; continue; }
    if (r.ok && r.text && r.text.length > 100) {
      if (/<\?xml|<rss|"products"\s*:|<feed/i.test(r.text)) {
        return { state: "pass", detail: `Structured feed detected at ${p}.` };
      }
    }
  }
  if (sawProxyError) {
    return { state: "unknown", detail: "Couldn't probe feed endpoints — proxy error on one or more paths." };
  }
  return { state: "fail", detail: "No product / services feed detected." };
}

async function checkOAuth(base) {
  const r1 = await safeFetch(base + "/.well-known/oauth-authorization-server");
  const r2 = await safeFetch(base + "/.well-known/openid-configuration");
  if ((r1.ok && /"issuer"/i.test(r1.text)) || (r2.ok && /"issuer"/i.test(r2.text))) {
    return { state: "pass", detail: "OAuth / OpenID discovery endpoint present — agents can authenticate." };
  }
  if (isProxyError(r1.reason) && isProxyError(r2.reason)) {
    return { state: "unknown", detail: "Couldn't probe OAuth discovery endpoints — proxy error on both paths." };
  }
  return { state: "fail", detail: "No OAuth discovery endpoint. ACP / agent auth not yet wired." };
}

/* ---------- Orchestrator ---------- */
async function runScan(url) {
  const base = url.replace(/\/$/, "");

  const log = (msg) => {
    const el = document.getElementById("scanLog");
    const line = document.createElement("div");
    line.innerHTML = `<span style="color: var(--muted);">${new Date().toISOString().slice(11, 19)}</span> &nbsp; ${msg}`;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  };
  const tick = (n) => document.getElementById("scanProgress").textContent = `${n} / ${CHECKS.length}`;

  const results = {};
  let done = 0;

  log(`→ Resolving <span style="color: var(--cyan-deep); font-weight:600;">${base}</span>`);

  log("→ Fetching /robots.txt …");
  const rob = await checkRobots(base);
  results.robots = rob.robots; results.bots = rob.bots;
  done += 2; tick(done); log(`✓ robots.txt: ${rob.robots.state.toUpperCase()} · bot policy: ${rob.bots.state.toUpperCase()}`);

  log("→ Fetching /llms.txt …");
  results.llmstxt = await checkLLMSTxt(base);
  done++; tick(done); log(`✓ llms.txt: ${results.llmstxt.state.toUpperCase()}`);

  log("→ Fetching /sitemap.xml …");
  results.sitemap = await checkSitemap(base);
  done++; tick(done); log(`✓ sitemap: ${results.sitemap.state.toUpperCase()}`);

  log("→ Parsing homepage HTML …");
  const hp = await checkHomepage(base);
  Object.assign(results, hp.out);
  done += 5; tick(done);
  log(`✓ JSON-LD: ${hp.out.jsonld.state.toUpperCase()} · OG: ${hp.out.ogmeta.state.toUpperCase()} · Org: ${hp.out.orgschema.state.toUpperCase()} · Product: ${hp.out.productsch.state.toUpperCase()} · Pricing: ${hp.out.pricing.state.toUpperCase()}`);

  log("→ Probing MCP endpoints …");
  results.mcp = await checkMCP(base);
  done++; tick(done); log(`✓ MCP: ${results.mcp.state.toUpperCase()}`);

  log("→ Probing /openapi.json · /swagger.json …");
  results.openapi = await checkOpenAPI(base);
  done++; tick(done); log(`✓ OpenAPI: ${results.openapi.state.toUpperCase()}`);

  log("→ Probing .well-known/ surfaces …");
  results.wellknown = await checkWellKnown(base);
  done++; tick(done); log(`✓ .well-known: ${results.wellknown.state.toUpperCase()}`);

  log("→ Probing product / services feed …");
  results.feed = await checkProductFeed(base);
  done++; tick(done); log(`✓ feed: ${results.feed.state.toUpperCase()}`);

  log("→ Probing OAuth / OpenID discovery …");
  results.oauth = await checkOAuth(base);
  done++; tick(done); log(`✓ oauth: ${results.oauth.state.toUpperCase()}`);

  log(`<span style="color: var(--emerald); font-weight:600;">✓ Scan complete.</span>`);

  return results;
}

/* ---------- Scoring + render ---------- */
// The last finished scan, for "Email me my results".
let lastScan = null;

function scoreAndRender(results) {
  const catTotals       = { discoverability: 0, structured: 0, access: 0, transaction: 0 };
  const catMax          = { discoverability: 0, structured: 0, access: 0, transaction: 0 };
  const catVerified     = { discoverability: 0, structured: 0, access: 0, transaction: 0 };
  const catTotalChecks  = { discoverability: 0, structured: 0, access: 0, transaction: 0 };
  let unknownCount = 0;

  CHECKS.forEach(c => {
    catTotalChecks[c.cat]++;
    const r = results[c.id];
    if (!r) return;
    if (r.state === "unknown") {
      unknownCount++;
      return; // exclude from BOTH totals and max
    }
    catVerified[c.cat]++;
    catMax[c.cat] += c.weight;
    if (r.state === "pass")      catTotals[c.cat] += c.weight;
    else if (r.state === "warn") catTotals[c.cat] += c.weight * 0.5;
  });

  const totalGot   = Object.values(catTotals).reduce((a, b) => a + b, 0);
  const totalMax   = Object.values(catMax).reduce((a, b) => a + b, 0);
  const scoreFloor = unknownCount > 7 || totalMax === 0;
  const overall    = scoreFloor ? null : Math.round((totalGot / totalMax) * 100);

  lastScan = { website: "", score: overall, checks: {} };
  CHECKS.forEach(c => { if (results[c.id]) lastScan.checks[c.id] = results[c.id].state; });

  // Overall score number
  const scoreEl = document.getElementById("overallScore");
  const denomEl = document.querySelector(".score-denom");
  if (scoreFloor) {
    scoreEl.textContent = "—";
    if (denomEl) denomEl.classList.add("hidden");
  } else {
    if (denomEl) denomEl.classList.remove("hidden");
    animateNumber("overallScore", overall);
  }

  // Verdict
  const verdict = scoreFloor
    ? verdictInconclusive(unknownCount)
    : verdictFor(overall);
  const badge = document.getElementById("verdictBadge");
  badge.textContent      = verdict.badge;
  badge.style.background = verdict.bg;
  badge.style.color      = verdict.fg;
  document.getElementById("verdictText").textContent = verdict.headline;

  const subEl = document.getElementById("verdictSub");
  let subHtml = verdict.sub;
  if (!scoreFloor && unknownCount > 0) {
    const tail = unknownCount === 1
      ? "1 check was inconclusive and excluded."
      : `${unknownCount} checks were inconclusive and excluded.`;
    subHtml += `<br><br><span class="verdict-sub-tail">${tail}</span>`;
  }
  subEl.innerHTML = subHtml;

  // Category cards
  const grid = document.getElementById("categoryGrid");
  grid.innerHTML = "";
  Object.entries(CATEGORIES).forEach(([key, meta], idx) => {
    const verified     = catVerified[key];
    const totalInCat   = catTotalChecks[key];
    const unknownInCat = totalInCat - verified;
    const catFloor     = verified < 2;
    const pct          = catMax[key] === 0 ? 0 : Math.round(catTotals[key] / catMax[key] * 100);
    const circ         = 2 * Math.PI * 34;
    const off          = catFloor ? circ : circ * (1 - pct / 100);

    const ringNumber = catFloor
      ? `<text x="40" y="46" text-anchor="middle" font-family="JetBrains Mono, monospace" font-size="20" font-weight="700" fill="var(--muted)">—</text>`
      : `<text x="40" y="46" text-anchor="middle" font-family="JetBrains Mono, monospace" font-size="16" font-weight="700" fill="var(--cyan-deep)">${pct}</text>`;

    const metaLine = catFloor
      ? `<div class="cat-card-meta"><span style="color: var(--muted); font-style: italic;">Inconclusive — ${unknownInCat} of ${totalInCat} couldn't be verified</span></div>`
      : `<div class="cat-card-meta">
          <span>${catTotals[key].toFixed(0)} / ${catMax[key]} pts${unknownInCat > 0 ? ` <span style="color:var(--muted);">(${unknownInCat} excluded)</span>` : ""}</span>
          <span style="color: ${pct >= 60 ? 'var(--emerald)' : pct >= 30 ? 'var(--amber)' : 'var(--ruby)'}; font-weight:600;">
            ${pct >= 60 ? 'Strong' : pct >= 30 ? 'Partial' : 'Weak'}
          </span>
         </div>`;

    const card = document.createElement("div");
    card.className = "cat-card reveal";
    card.style.animationDelay = `${0.15 + idx * 0.08}s`;
    card.innerHTML = `
      <div class="cat-card-head">
        <div>
          <div class="cat-card-num">0${idx + 1}</div>
          <div class="cat-card-title">${meta.label}</div>
          <div class="cat-card-blurb">${meta.blurb}</div>
        </div>
        <svg width="80" height="80" viewBox="0 0 80 80" aria-hidden="true">
          <circle cx="40" cy="40" r="34" class="ring-bg" fill="none" stroke-width="6"/>
          <circle cx="40" cy="40" r="34" class="ring-fg" fill="none" stroke-width="6" stroke-linecap="round"
                  stroke-dasharray="${circ}" stroke-dashoffset="${circ}"
                  transform="rotate(-90 40 40)" />
          ${ringNumber}
        </svg>
      </div>
      ${metaLine}
    `;
    grid.appendChild(card);
    requestAnimationFrame(() => {
      card.querySelector(".ring-fg").style.strokeDashoffset = off;
    });
  });

  // Detailed checks list
  const list = document.getElementById("checksList");
  list.innerHTML = "";
  Object.entries(CATEGORIES).forEach(([catKey, meta]) => {
    const header = document.createElement("div");
    header.className = "check-cat-header";
    header.textContent = meta.label;
    list.appendChild(header);

    CHECKS.filter(c => c.cat === catKey).forEach(c => {
      const r = results[c.id] || { state: "unknown", detail: "Check did not run." };
      const row = document.createElement("div");
      row.className = "check-row";

      const ptsHtml = r.state === "pass"    ? `${c.weight} / ${c.weight} pts`
                    : r.state === "warn"    ? `${(c.weight * 0.5).toFixed(1)} / ${c.weight} pts`
                    : r.state === "info"    ? `Not scored`
                    : r.state === "unknown" ? `— / ${c.weight} pts <span style="opacity:.7;">(excluded)</span>`
                    :                         `0 / ${c.weight} pts`;

      row.innerHTML = `
        <span class="check-dot dot-${r.state}"></span>
        <div>
          <div class="check-label">${c.label}</div>
          <div class="check-hint">${c.hint}</div>
          <div class="check-detail">${r.detail}</div>
        </div>
        <div>
          <div class="check-state" style="color: ${stateColor(r.state)};">${stateLabel(r.state)}</div>
          <div class="check-points">${ptsHtml}</div>
        </div>
      `;
      list.appendChild(row);
    });
  });
}

function stateLabel(s) { return { pass: "Pass", warn: "Partial", fail: "Fail", unknown: "Unknown", info: "Optional" }[s] || s; }
function stateColor(s) { return { pass: "var(--emerald)", warn: "var(--amber)", fail: "var(--ruby)", unknown: "var(--muted)", info: "var(--muted)" }[s] || "var(--muted)"; }

function verdictFor(score) {
  if (score >= 80) return {
    badge: "Agent-native",
    bg: "#d1fae5", fg: "#065f46",
    headline: "Genuinely agent-native.",
    sub: "Most businesses won't reach this level for 18–24 months. Lock in your lead with monitoring and keep shipping."
  };
  if (score >= 60) return {
    badge: "Agent-ready",
    bg: "#cffafe", fg: "#083344",
    headline: "A solid foundation.",
    sub: "You've covered the basics. The gap to agent-native is mostly infrastructure work: MCP, machine-readable feeds, agent auth."
  };
  if (score >= 30) return {
    badge: "Partial",
    bg: "#fef3c7", fg: "#92400e",
    headline: "Some signals are there — most aren't.",
    sub: "You've probably done decent SEO. Agent readiness is a different stack, and the gaps are the expensive bits. Fixable in 30–60 days with focus."
  };
  return {
    badge: "Invisible",
    bg: "#fecaca", fg: "#991b1b",
    headline: "Right now, to an agent, you essentially don't exist.",
    sub: "That's not a failing. Many UK SMEs start here. The upside is quick wins are genuinely quick. Start with the red rows below."
  };
}

function verdictInconclusive(unknownCount) {
  return {
    badge: "Inconclusive",
    bg: "#f1f5f9", fg: "#475569",
    headline: "We couldn't reach enough of your site to score reliably.",
    sub: `${unknownCount} of ${CHECKS.length} checks were inconclusive — the proxy couldn't reach the site, was rate-limited, or timed out. Try again in a minute. If the same checks keep failing, your site may be down or behind aggressive bot protection that also blocks AI agents — which is itself an agent-readiness problem worth fixing.`
  };
}

function animateNumber(id, target) {
  const el  = document.getElementById(id);
  const dur = 1400;
  const start = performance.now();
  function step(now) {
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(eased * target);
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
  // Browsers pause animation frames in background tabs: make sure the real score
  // is always shown, even if the visitor switched tabs while the scan ran.
  setTimeout(() => { el.textContent = target; }, dur + 100);
}

/* ---------- Form handling ---------- */
document.getElementById("scanForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("urlInput");
  let raw = input.value.trim();
  if (!raw) {
    alert("Please enter your website URL first.");
    input.focus();
    return;
  }
  raw = raw.replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!raw.includes(".")) {
    alert("That doesn't look like a valid domain.");
    input.focus();
    return;
  }
  const url = "https://" + raw;

  const btn = document.getElementById("scanBtn");
  btn.disabled = true;
  btn.textContent = "Scanning…";

  document.getElementById("scanSection").classList.remove("hidden");
  document.getElementById("resultsSection").classList.add("hidden");
  document.getElementById("scanLog").innerHTML = "";
  document.getElementById("scanTarget").textContent = raw;
  document.getElementById("scanProgress").textContent = `0 / ${CHECKS.length}`;
  document.getElementById("scanSection").scrollIntoView({ behavior: "smooth", block: "start" });

  try {
    const results = await runScan(url);
    scoreAndRender(results);
    lastScan.website = raw;
    resetEmailForm();
    document.getElementById("resultsSection").classList.remove("hidden");
    setTimeout(() => {
      document.getElementById("resultsSection").scrollIntoView({ behavior: "smooth", block: "start" });
    }, 400);
  } catch (err) {
    alert("Scan failed: " + err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = "Run free scan &nbsp;→";
  }
});

/* ---------- Email me my results ----------
   Optional. Only the check ids, their states and the score are sent; the words
   in the email are written on the server. */
const EMAIL_ENDPOINT = "https://aeo-rex.com/.netlify/functions/agentrex_results";
const EMAIL_FAILED = "Sorry, that did not send. Please try again, or email shanazbegum@aeo-rex.com";

function emailMessage(text, isError) {
  const el = document.getElementById("emailMsg");
  el.textContent = text;
  el.classList.toggle("is-error", !!isError);
}

function resetEmailForm() {
  document.getElementById("emailForm").classList.remove("hidden");
  emailMessage("", false);
}

document.getElementById("emailForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("emailInput");
  const email = input.value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    emailMessage("Please check your email address.", true);
    input.focus();
    return;
  }
  if (!lastScan) { emailMessage("Please run the scan first.", true); return; }

  const btn = document.getElementById("emailBtn");
  btn.disabled = true;
  btn.textContent = "Sending…";
  emailMessage("", false);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(EMAIL_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        website: lastScan.website,
        score: lastScan.score,
        checks: lastScan.checks,
        marketing_consent: document.getElementById("emailConsent").checked ? "yes" : "no",
        agx_hp: document.getElementById("emailHp").value
      }),
      signal: ctrl.signal
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) {
      document.getElementById("emailForm").classList.add("hidden");
      emailMessage("Sent. Check your inbox, and your junk folder just in case.", false);
    } else {
      emailMessage(data.error || EMAIL_FAILED, true);
    }
  } catch (err) {
    emailMessage(EMAIL_FAILED, true);
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = "Email my results";
  }
});
