// Snitch TopWear Allocation Engine - serves the HTML that `python -m engine.build` publishes to Workers KV (key "index.html"),
// plus a small JSON API for saved allocations and store rules (same KV namespace, same password).
// Optional password: `npx wrangler secret put SITE_PASSWORD` (any username, that password).
// On-time refresh: the cron trigger in wrangler.toml starts the GitHub workflow (GitHub's own schedule often runs late).
// Needs `npx wrangler secret put GH_TOKEN` (fine-grained token, this repo only, "Actions: Read and write").
//
// KV keys
//   alloc:<id>  {meta, lines}  expires 35 days after saving; list metadata = meta (name, date, poc, stores, skus, units, by)
//   rule:<id>   {}             the rule itself lives in the key metadata (small), optional expiry
// Stock block: a saved allocation reserves its WH stock (prepack codes + loose units per SKU x zone x size + loose f   resh
// sets) until meta.blk (ms, 10:00 IST the next day). GET /api/reserved sums the active blocks; deleting releases them.
const ALLOC_TTL = 35 * 86400;
const MAX_ALLOC_BYTES = 2 * 1024 * 1024;
const RULE_TYPES = ["sku", "design", "meta", "colour", "sleeve", "band", "fit", "collar", "material", "similar", "less", "note"];
const ID_RE = /^[a-z0-9]{6,32}$/;

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const str = (v, n) => String(v == null ? "" : v).slice(0, n);

function authorised(request, env) {
  if (!env.SITE_PASSWORD) return true;
  const auth = request.headers.get("Authorization") || "";
  let pass = "";
  if (auth.startsWith("Basic ")) {
    try { pass = atob(auth.slice(6)).split(":").slice(1).join(":"); } catch (e) { pass = ""; }
  }
  return pass === env.SITE_PASSWORD;
}

// who is logged in: Cloudflare Access email when the site is behind Access, else the Basic-auth username
// Access already authenticated the request, so the token is only read (not verified) to get the email for "Saved by"
function accessEmail(request) {
  const em = request.headers.get("Cf-Access-Authenticated-User-Email");
  if (em) return em;
  const ck = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") || (ck ? ck[1] : "");
  try {
    const p = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const e = JSON.parse(atob(p + "===".slice((p.length + 3) % 4))).email;
    return /^[^@\s]+@[^@\s]+$/.test(e || "") ? e : "";
  } catch (e) { return ""; }
}
function userOf(request) {
  const em = accessEmail(request);
  if (em) return str(em, 80);
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Basic ")) {
    try { return str(atob(auth.slice(6)).split(":")[0].trim(), 80); } catch (e) { return ""; }
  }
  return "";
}

async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await env.TW.list({ prefix, cursor });
    for (const k of r.keys) out.push({ id: k.name.slice(prefix.length), meta: k.metadata || {}, exp: k.expiration || null });
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return out;
}

async function readBody(request) {
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > MAX_ALLOC_BYTES) throw new Error("too large");
  const txt = await request.text();
  if (txt.length > MAX_ALLOC_BYTES) throw new Error("too large");
  return JSON.parse(txt);
}

async function api(request, env, path) {
  const m = request.method, who = userOf(request);
  if (path === "/api/me" && m === "GET") return json({ user: who });
  // ---- saved allocations
  if (path === "/api/allocs" && m === "GET") return json(await listAll(env, "alloc:"));
  if (path === "/api/allocs" && m === "POST") {
    let b;
    try { b = await readBody(request); } catch (e) { return json({ error: "body must be JSON under 2 MB" }, 400); }
    if (!b || !b.meta || !Array.isArray(b.lines) || !b.lines.length || b.lines.length > 50000) return json({ error: "meta and lines required" }, 400);
    const x = b.meta, id = newId();
    const meta = { name: str(x.name, 120), date: str(x.date, 10), poc: str(x.poc, 40), stores: +x.stores || 0, skus: +x.skus || 0,
      units: +x.units || 0, by: who || str(x.by, 80), src: str(x.src, 20), created: Date.now(), blk: 0 };
    const res = b.res && typeof b.res === "object" ? {
      loose: (Array.isArray(b.res.loose) ? b.res.loose : []).filter(r => Array.isArray(r) && r.length === 3 && Array.isArray(r[2]))
        .map(r => [str(r[0], 40), r[1] ? 1 : 0, r[2].slice(0, 10).map(v => Math.max(0, parseInt(v, 10) || 0))]),
      codes: (Array.isArray(b.res.codes) ? b.res.codes : []).map(c => str(c, 60)).filter(Boolean),
      fso: (Array.isArray(b.res.fso) ? b.res.fso : []).filter(r => Array.isArray(r) && r.length === 3)
        .map(r => [str(r[0], 40), r[1] ? 1 : 0, Math.max(0, parseInt(r[2], 10) || 0)]),
    } : null;
    const until = +(b.res && b.res.until) || 0;                 // ms; 10:00 IST the next day (computed by the page)
    if (res && until > Date.now() && until < Date.now() + 3 * 86400000) meta.blk = until;
    if (!meta.name || !/^\d{4}-\d{2}-\d{2}$/.test(meta.date)) return json({ error: "name and date (YYYY-MM-DD) required" }, 400);
    const csv = Array.isArray(b.csv) ? b.csv.filter(x => typeof x === "string") : [];        // the exact downloaded file, for re-download
    await env.TW.put("alloc:" + id, JSON.stringify({ meta, cfg: b.cfg || null, lines: b.lines, csv, res: meta.blk ? res : null }), { expirationTtl: ALLOC_TTL, metadata: meta });
    return json({ id, meta, exp: Math.floor(Date.now() / 1000) + ALLOC_TTL });
  }
  if (path === "/api/reserved" && m === "GET") {          // sum of active stock blocks
    const now = Date.now(), out = { loose: {}, codes: [], fso: {}, allocs: [] };
    for (const a of await listAll(env, "alloc:")) {
      if (!(a.meta.blk > now)) continue;
      const v = await env.TW.get("alloc:" + a.id, { type: "json" });
      if (!v || !v.res) continue;
      for (const [sku, z, sz] of v.res.loose) { const k = sku + "|" + z, t = out.loose[k] || (out.loose[k] = Array(10).fill(0)); sz.forEach((u, i) => t[i] += u); }
      out.codes.push(...v.res.codes);
      for (const [sku, z, n] of v.res.fso) { const k = sku + "|" + z; out.fso[k] = (out.fso[k] || 0) + n; }
      out.allocs.push({ id: a.id, name: a.meta.name, until: a.meta.blk, units: a.meta.units });
    }
    return json(out);
  }
  let mm = path.match(/^\/api\/allocs\/([a-z0-9]+)$/);
  if (mm && ID_RE.test(mm[1])) {
    if (m === "GET") { const v = await env.TW.get("alloc:" + mm[1], { type: "json" }); return v ? json(v) : json({ error: "not found (expired?)" }, 404); }
    if (m === "DELETE") { await env.TW.delete("alloc:" + mm[1]); await env.TW.delete("so:" + mm[1]); return json({ ok: true }); }
  }
  // ---- store rules (from merchandiser remarks)
  if (path === "/api/rules" && m === "GET") return json(await listAll(env, "rule:"));
  if (path === "/api/rules" && m === "POST") {
    let b;
    try { b = await readBody(request); } catch (e) { return json({ error: "body must be JSON" }, 400); }
    const bc = parseInt(b && b.bc, 10), type = str(b && b.type, 12);
    if (!(bc > 0) || !RULE_TYPES.includes(type)) return json({ error: "bc and a valid type required" }, 400);
    // rules are their own keys: they outlive the saved allocation (auto-deleted at 35 days) and are kept after they
    // expire, for the record. The expiry lives in the metadata (exp, unix seconds; 0 = until removed) and the engine
    // ignores expired rules; only "Remove" deletes a rule. so / allocName keep the context once the allocation is gone.
    const days = parseInt(b.days, 10), id = newId();
    const rule = { bc, type, value: str(b.value, 80), sku: str(b.sku, 40), text: str(b.text, 300), by: who || str(b.by, 80),
      alloc: str(b.alloc, 32), allocName: str(b.allocName, 80), so: str(b.so, 30), attr: str(b.attr, 12),
      store: str(b.store, 60), cat: str(b.cat, 12), created: Date.now(),
      exp: days > 0 ? Math.floor(Date.now() / 1000) + Math.min(days, 3650) * 86400 : 0 };
    if (JSON.stringify(rule).length > 1000) return json({ error: "remark too long" }, 400);   // KV metadata limit 1024 bytes
    await env.TW.put("rule:" + id, "{}", { metadata: rule });
    return json({ id, meta: rule, exp: rule.exp || null });
  }
  mm = path.match(/^\/api\/rules\/([a-z0-9]+)$/);
  if (mm && ID_RE.test(mm[1]) && m === "DELETE") { await env.TW.delete("rule:" + mm[1]); return json({ ok: true }); }
  // ---- SO numbers (Download SO): reserve n numbers above max(B2B max at the last refresh, everything issued before)
  if (path === "/api/so/reserve" && m === "POST") {
    const b = await readBody(request), n = parseInt(b.n, 10), b2b = parseInt(b.b2bMax, 10) || 0;
    if (!(n > 0 && n <= 200)) return json({ error: "n must be 1-200" }, 400);
    const reg = JSON.parse((await env.TW.get("so:register")) || "{}"), base = Math.max(b2b, +reg.max || 0);
    if (base + n > 99999) return json({ error: "5-digit SO numbers exhausted" }, 409);
    await env.TW.put("so:register", JSON.stringify({ max: base + n, at: Date.now(), by: who || "" }));
    return json({ base });
  }
  // SO file of a saved allocation: issued once, re-downloads give the same codes; expires with the allocation
  mm = path.match(/^\/api\/allocs\/([a-z0-9]+)\/so$/);
  if (mm && ID_RE.test(mm[1]) && m === "GET") { const v = await env.TW.get("so:" + mm[1]); return v ? json(JSON.parse(v)) : json({ error: "none" }, 404); }
  if (mm && ID_RE.test(mm[1]) && m === "PUT") {
    if (!(await env.TW.get("alloc:" + mm[1]))) return json({ error: "allocation not found" }, 404);
    if (await env.TW.get("so:" + mm[1])) return json({ error: "SO already issued" }, 409);
    const b = await readBody(request);
    if (!Array.isArray(b.rows) || !b.rows.length) return json({ error: "rows required" }, 400);
    await env.TW.put("so:" + mm[1], JSON.stringify({ rows: b.rows, at: Date.now(), by: who || "" }), { expirationTtl: ALLOC_TTL });
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/api/");
    if (!isApi && url.pathname !== "/" && url.pathname !== "/index.html") {
      return new Response("Not found", { status: 404 });
    }
    if (!authorised(request, env)) {
      return new Response("Authentication required", {
        status: 401, headers: { "WWW-Authenticate": 'Basic realm="Snitch TopWear Allocation", charset="UTF-8"' },
      });
    }
    if (isApi) {
      try { return await api(request, env, url.pathname); }
      catch (e) { return json({ error: "server error: " + e.message }, 500); }
    }
    const head = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
    // the build publishes the page gzip-compressed (index.html.gz, KV holds 25 MiB per value): sent as-is with
    // Content-Encoding gzip (encodeBody "manual" = do not compress again); the plain key is the fallback
    const gz = await env.TW.get("index.html.gz", { type: "stream" });
    if (gz) return new Response(gz, { headers: { ...head, "Content-Encoding": "gzip" }, encodeBody: "manual" });
    const html = await env.TW.get("index.html", { type: "stream" });
    if (!html) {
      return new Response("Not published yet - run the GitHub Action (TopWear refresh).",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return new Response(html, { headers: head });
  },

  async scheduled(event, env, ctx) {
    if (!env.GH_TOKEN || !env.GH_REPO) {
      console.log("refresh trigger skipped: GH_TOKEN secret or GH_REPO var not set");
      return;
    }
    const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/refresh.yml/dispatches`, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.GH_TOKEN, "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "topwearalloc-worker",
      },
      body: JSON.stringify({ ref: env.GH_REF || "main", inputs: { refresh_only: "true" } }),
    });
    if (res.status !== 204) throw new Error(`workflow dispatch failed (${res.status}): ${await res.text()}`);
    console.log("refresh dispatched for cron", event.cron);
  },
};
