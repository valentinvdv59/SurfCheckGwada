/* Récupère les prévisions Météo-France (AROME Antilles et modèle de vagues WW3 Guadeloupe à 0,002°)
   pour les points d'une région et écrit un JSON compact que le relais servira à l'app.
   Lancé par .github/workflows/mf-fetch.yml (GitHub Actions), jamais dans le navigateur :
   la clé est dans le secret MF_APIKEY et ne doit apparaître dans aucun fichier.

   Usage : MF_APIKEY=... node tools/mf_fetch.mjs regions/gwada.json out/gwada.json [heures] [regions/gwada.fonds.json]

   Pièges vérifiés le 4 déc. 2026 :
   - une requête par échéance (une plage time(a,b) est refusée) ;
   - pas de couverture « direction du vent » dans AROME : on la calcule avec U et V ;
   - la rafale n'existe pas à l'échéance 0 ;
   - quotas 50 requêtes/min pour AROME et pour les vagues (on reste à 45) ;
   - une zone trop petite pour la grille des vagues renvoie 404. */
import fs from "node:fs";
import path from "node:path";
import {readTiff} from "./tiff.mjs";

const BASE = process.env.MF_BASE || "https://public-api.meteofrance.fr/public"; /* MF_BASE : serveur simulé pour les tests */
const AROME = `${BASE}/arome/1.0/wcs/MF-NWP-HIGHRES-AROME-OM-0025-ANTIL-WCS`;
const WAVES = `${BASE}/wavesmodels/1.0/wcs/MF-NWP-HIGHRES-WW3ARO-GUAD-0002-WCS`;
const KEY = process.env.MF_APIKEY;
const [regionFile, outFile, hoursArg] = process.argv.slice(2);
const HOURS = +(hoursArg || 48);
if (!KEY) { console.error("MF_APIKEY manquant"); process.exit(2); }
if (!regionFile || !outFile) { console.error("usage: node tools/mf_fetch.mjs regions/gwada.json out/gwada.json [heures]"); process.exit(2); }

const region = JSON.parse(fs.readFileSync(regionFile, "utf8"));
const pts = [...new Set(region.spots.map(s => s.pt))];
const ll = Object.fromEntries(region.spots.map(s => [s.pt, s.ll]));
const wl = p => (region.wpt && region.wpt[p]) || ll[p];
/* Points de lecture au pied de chaque spot (là où le fond fait 5 m ou plus, vers le large), calculés depuis Litto3D
   par tools/fonds-marins/fonds_app.py dans regions/<id>.fonds.json. On lit la première cellule valide du modèle 200 m. */
const fondsFile = process.argv[5] || regionFile.replace(/\.json$/, ".fonds.json");
const FONDS = fs.existsSync(fondsFile) ? (JSON.parse(fs.readFileSync(fondsFile, "utf8")).spots || {}) : {};
const LECT = Object.fromEntries(region.spots.filter(s => FONDS[s.id] && FONDS[s.id].lect && FONDS[s.id].lect.length).map(s => [s.id, FONDS[s.id].lect]));

const sleep = ms => new Promise(r => setTimeout(r, ms));
/* Une file par API pour respecter son quota (45 requêtes par minute). */
function limiter(perMin) {
  let next = 0;
  return async () => { const now = Date.now(); const at = Math.max(now, next); next = at + 60000 / perMin; if (at > now) await sleep(at - now); };
}
const gate = {arome: limiter(45), waves: limiter(45)};
const stats = {req: 0, ok: 0, e404: 0, err: 0};

async function get(api, url, binary) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await gate[api]();
    stats.req++;
    let r;
    try { r = await fetch(url, {headers: {apikey: KEY}}); }
    catch (e) { stats.err++; await sleep(5000); continue; }
    if (r.status === 429) { await sleep(61000); continue; }
    if (r.status === 404) { stats.e404++; return null; }
    if (r.status >= 500) { await sleep(5000 * (attempt + 1)); continue; }
    if (!r.ok) { stats.err++; throw new Error(`${api} HTTP ${r.status} ${url.replace(/\?.*/, "")} ${(await r.text()).slice(0, 300)}`); }
    stats.ok++;
    return binary ? Buffer.from(await r.arrayBuffer()) : await r.text();
  }
  stats.err++;
  return null;
}

/* GetCapabilities : CoverageId de la forme NOM___2026-12-04T06.00.00Z. On garde, par nom, le run le plus récent. */
async function latest(api, base) {
  const xml = await get(api, `${base}/GetCapabilities?service=WCS&version=2.0.1&language=eng`);
  if (!xml) throw new Error(`${api}: GetCapabilities vide`);
  const ids = [...xml.matchAll(/<(?:wcs:)?CoverageId>([^<]+)<\/(?:wcs:)?CoverageId>/g)].map(m => m[1]);
  const by = {};
  for (const id of ids) {
    const m = id.match(/^(.*)___(\d{4}-\d\d-\d\dT\d\d)\.(\d\d)\.(\d\d)Z$/);
    if (!m) continue;
    const run = `${m[2]}:${m[3]}:${m[4]}Z`;
    if (!by[m[1]] || by[m[1]].run < run) by[m[1]] = {id, run};
  }
  return by;
}

function bbox(list, pad) {
  const la = list.map(p => p[0]), lo = list.map(p => p[1]);
  const r = x => Math.round(x * 1000) / 1000;
  return {s: r(Math.min(...la) - pad), n: r(Math.max(...la) + pad), w: r(Math.min(...lo) - pad), e: r(Math.max(...lo) + pad)};
}

async function coverage(api, base, id, box, time, height) {
  let q = `${base}/GetCoverage?service=WCS&version=2.0.1&coverageid=${encodeURIComponent(id)}`
    + `&subset=lat(${box.s},${box.n})&subset=long(${box.w},${box.e})`;
  if (height != null) q += `&subset=height(${height})`;
  q += `&subset=time(${time})&format=image/tiff`;
  const buf = await get(api, q, true);
  return buf ? readTiff(buf) : null;
}

/* Valeur à un point : moyenne des cellules valides dans un rayon (en degrés), ou cellule la plus proche si rayon 0. */
function sample(g, lat, lon, rad, circular) {
  const vals = [];
  for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) {
    const la = g.lat0 + (j + 0.5) * g.dlat, lo = g.lon0 + (i + 0.5) * g.dlon;
    if (Math.abs(la - lat) > rad + Math.abs(g.dlat) / 2 || Math.abs(lo - lon) > rad + g.dlon / 2) continue;
    const v = g.data[j * g.w + i];
    if (v == null || !isFinite(v) || v === g.nodata || Math.abs(v) > 1e6) continue;
    vals.push(v);
  }
  if (!vals.length) return null;
  if (circular) {
    let x = 0, y = 0; for (const v of vals) { x += Math.cos(v * Math.PI / 180); y += Math.sin(v * Math.PI / 180); }
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}
function nearest(g, lat, lon) {
  const j = Math.min(g.h - 1, Math.max(0, Math.floor((lat - g.lat0) / g.dlat)));
  const i = Math.min(g.w - 1, Math.max(0, Math.floor((lon - g.lon0) / g.dlon)));
  const v = g.data[j * g.w + i];
  return v == null || !isFinite(v) || v === g.nodata ? null : v;
}

const iso = (run, h) => new Date(Date.parse(run) + h * 3600e3).toISOString().replace(/\.000Z$/, "Z");
const r1 = x => x == null ? null : Math.round(x * 10) / 10;
const r2 = x => x == null ? null : Math.round(x * 100) / 100;
const MS2KN = 1.943844;

/* Vent AROME à 10 m : U, V (direction et force) et rafale, cellule la plus proche du spot. */
async function arome() {
  const by = await latest("arome", AROME);
  const pick = re => Object.keys(by).find(k => re.test(k));
  const U = pick(/^U_COMPONENT_OF_WIND__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND$/), V = pick(/^V_COMPONENT_OF_WIND__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND$/);
  const G = pick(/^WIND_SPEED_GUST__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND$/);
  if (!U || !V) throw new Error("AROME : U/V introuvables. Noms disponibles : " + Object.keys(by).filter(k => /WIND/.test(k)).join(", "));
  const run = by[U].run;
  const box = bbox(pts.map(p => ll[p]), 0.05);
  const out = Object.fromEntries(pts.map(p => [p, {ws: [], wd: [], gu: []}]));
  const times = [];
  for (let h = 1; h <= HOURS; h++) {
    const t = iso(run, h);
    const [gu, gv, gg] = await Promise.all([
      coverage("arome", AROME, by[U].id, box, t, 10), coverage("arome", AROME, by[V].id, box, t, 10),
      G ? coverage("arome", AROME, by[G].id, box, t, 10) : null]);
    if (!gu || !gv) continue;
    times.push(t);
    for (const p of pts) {
      const [la, lo] = ll[p]; const u = nearest(gu, la, lo), v = nearest(gv, la, lo);
      const o = out[p];
      o.ws.push(u == null || v == null ? null : r1(Math.hypot(u, v) * MS2KN));
      /* Direction d'où vient le vent, en degrés. */
      o.wd.push(u == null || v == null ? null : Math.round((Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360));
      const gv2 = gg ? nearest(gg, la, lo) : null;
      o.gu.push(gv2 == null ? null : r1(gv2 * MS2KN));
    }
  }
  return {run, model: "AROME Antilles 0,025°", times, pts: out, grid: box};
}

/* Vagues WW3 Guadeloupe 0,002° : on prend les variables dont le nom correspond, moyenne sur ±0,01° autour du point au large. */
const WAVE_VARS = [
  ["hs", /^SIGNIFICANT_HEIGHT_OF_COMBINED_WIND_WAVES_AND_SWELL/, false, r2],
  ["tp", /^TOTAL_PEAK_WAVE_PERIOD|PEAK_PERIOD|PERIOD_OF_PEAK/, false, r1],
  ["dir", /^(MEAN_)?DIRECTION_OF_(COMBINED_)?WIND_WAVES_AND_SWELL|^MEAN_WAVE_DIRECTION/, true, Math.round],
  ["sh", /^SIGNIFICANT_HEIGHT_OF_(THE_)?(PRIMARY_|TOTAL_)?SWELL/, false, r2],
  ["sp", /^PEAK_PRIMARY_SWELL_PERIOD|(MEAN_)?PERIOD_OF_(THE_)?(PRIMARY_|TOTAL_)?SWELL/, false, r1],
  ["sd", /^MEAN_DIRECTION_OF_(THE_)?(PRIMARY_|TOTAL_)?SWELL/, true, Math.round],
  ["ww", /^SIGNIFICANT_HEIGHT_OF_WIND_WAVES/, false, r2],
];
async function waves() {
  const by = await latest("waves", WAVES);
  const names = Object.keys(by);
  console.log("Vagues, couvertures disponibles :", names.join(", "));
  const chosen = [];
  for (const [k, re, circ, rnd] of WAVE_VARS) { const n = names.find(x => re.test(x)); if (n) chosen.push({k, n, circ, rnd}); }
  console.log("Vagues, variables retenues :", chosen.map(c => `${c.k}=${c.n}`).join(", "));
  if (!chosen.find(c => c.k === "hs")) throw new Error("Vagues : hauteur significative introuvable");
  const run = by[chosen[0].n].run;
  const W = pts.map(wl);
  const box = bbox(W.concat(...Object.values(LECT).map(l => l.map(q => [q[0], q[1]]))), 0.015);
  const out = Object.fromEntries(pts.map(p => [p, Object.fromEntries(chosen.map(c => [c.k, []]))]));
  /* au pied des spots : cellule la plus proche du premier point de lecture où le modèle a une valeur */
  const foot = Object.fromEntries(Object.keys(LECT).map(id => [id, Object.assign({at: null}, Object.fromEntries(chosen.map(c => [c.k, []])))]));
  const times = [];
  for (let h = 1; h <= HOURS; h++) {
    const t = iso(run, h);
    const grids = await Promise.all(chosen.map(c => coverage("waves", WAVES, by[c.n].id, box, t, null)));
    if (!grids[0]) continue;
    times.push(t);
    pts.forEach((p, i) => chosen.forEach((c, j) => {
      const g = grids[j]; const v = g ? sample(g, W[i][0], W[i][1], 0.01, c.circ) : null;
      out[p][c.k].push(v == null ? null : c.rnd(v));
    }));
    for (const [id, l] of Object.entries(LECT)) {
      const F = foot[id];
      if (!F.at) F.at = l.find(q => nearest(grids[0], q[0], q[1]) != null) || null;
      chosen.forEach((c, j) => { const v = F.at && grids[j] ? nearest(grids[j], F.at[0], F.at[1]) : null; F[c.k].push(v == null ? null : c.rnd(v)); });
    }
  }
  return {run, model: "WW3 Météo-France Guadeloupe 0,002°", vars: Object.fromEntries(chosen.map(c => [c.k, c.n])), times, pts: out, foot, grid: box};
}

const t0 = Date.now();
const [a, w] = await Promise.allSettled([arome(), waves()]);
const res = {
  region: region.id, at: new Date().toISOString(),
  src: "Météo-France (portail API, Licence Ouverte Etalab 2.0)", fonds: "Points au pied des spots : Litto3D Guadeloupe (Shom, IGN)",
  wind: a.status === "fulfilled" ? a.value : {error: String(a.reason && a.reason.message || a.reason)},
  waves: w.status === "fulfilled" ? w.value : {error: String(w.reason && w.reason.message || w.reason)},
};
fs.mkdirSync(path.dirname(outFile), {recursive: true});
fs.writeFileSync(outFile, JSON.stringify(res));
console.log(`Requêtes ${stats.req} (ok ${stats.ok}, 404 ${stats.e404}, erreurs ${stats.err}) en ${Math.round((Date.now() - t0) / 1000)} s`);
console.log(`Vent : ${res.wind.error || res.wind.times.length + " échéances, run " + res.wind.run}`);
console.log(`Vagues : ${res.waves.error || res.waves.times.length + " échéances, run " + res.waves.run}`);
if (res.wind.error && res.waves.error) process.exit(1);
