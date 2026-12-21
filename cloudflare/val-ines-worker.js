// VAL & INES : liste d'invités partagée.
// GET /api/list  -> {v, data}   (v = 0 et data = null tant que rien n'est enregistré)
// PUT /api/list  <- {v, data}   enregistre si v est la version actuelle, sinon 409 avec la version actuelle
// Accès à la liste : en-tête x-key égal au secret KEY du worker.
// Toute autre adresse : la page, prise sur GitHub Pages.
const PAGE = "https://valentinvdv59.github.io/SurfCheckGwada/anniv/";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, PUT, OPTIONS",
  "access-control-allow-headers": "content-type, x-key",
};
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/list") {
      if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
      if (!env.KEY || req.headers.get("x-key") !== env.KEY) return json({ error: "key" }, 401);
      const cur = (await env.LIST.get("list", "json")) || { v: 0, data: null };
      if (req.method === "GET") return json(cur);
      if (req.method === "PUT") {
        let body;
        try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
        if (!body || typeof body.v !== "number" || !body.data || !Array.isArray(body.data.people)) return json({ error: "bad_body" }, 400);
        const txt = JSON.stringify(body.data);
        if (txt.length > 500000) return json({ error: "too_big" }, 413);
        if (body.v !== cur.v) return json(cur, 409);
        const next = { v: cur.v + 1, data: body.data, at: new Date().toISOString() };
        await env.LIST.put("list", JSON.stringify(next));
        return json({ v: next.v });
      }
      return json({ error: "method" }, 405);
    }
    const r = await fetch(PAGE, { cf: { cacheTtl: 30 } });
    const h = new Headers(r.headers);
    h.set("cache-control", "no-cache");
    h.set("content-type", "text/html; charset=utf-8");
    return new Response(r.body, { status: r.status, headers: h });
  },
};
