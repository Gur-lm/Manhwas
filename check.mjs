// Vérifie les nouveaux chapitres de chaque série de suivi.json, dans cet ordre :
// 1) La page d'accueil de la série sur ton site : on y lit le numéro du dernier chapitre listé.
// 2) Si la page ne donne rien : on teste si le chapitre suivant existe (liens du type chapter-{n}).
// 3) Si le site bloque les robots : MangaUpdates, en comptant seulement ses NOUVELLES sorties.
// Écrit nouveautes.json (lu par l'appli) et feed.xml (flux RSS).
import { readFile, writeFile } from "node:fs/promises";

const V = 3; // version du format : à chaque changement, les anciennes estimations MangaUpdates sont recalculées
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const MU = "https://api.mangaupdates.com/v1";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async (f, fb) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return fb; } };
const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

async function get(url, opt = {}) {
  try {
    const r = await fetch(url, { ...opt, headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,*/*", "Accept-Language": "en-US,en;q=0.9", ...(opt.headers || {}) }, redirect: "follow", signal: AbortSignal.timeout(20000) });
    const body = await r.text();
    return { status: r.status, url: r.url, body };
  } catch (e) { return { status: 0, url, body: "", error: String(e) }; }
}
const blocked = p => p.status === 403 || p.status === 503 || p.status === 429 || /just a moment|cf-chl|challenge-platform|attention required/i.test(p.body.slice(0, 20000));

// ---------- 1) Page d'accueil de la série ----------
const CH_IN_URL = /(?:chapter|chapitre|chap|episode|ep|ch)[-_.\/]?0*(\d{1,4}(?:[.-]\d)?)(?![\d])/i;
function slugWords(s) {
  const fromTitle = s.title.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, " ").split(" ");
  return [...new Set(fromTitle.filter(w => w.length > 3 && !["the", "this", "that", "with", "from", "like", "please"].includes(w)))];
}
function pageCandidates(s, known) {
  const list = [];
  const add = u => { if (u && !list.includes(u)) list.push(u); };
  add(s.page); add(known);
  let u; try { u = new URL(s.url || (s.template || "").replace("{n}", s.chapter || 1)); } catch { return list; }
  const segs = u.pathname.split("/").filter(Boolean);
  const i = segs.findIndex(x => CH_IN_URL.test(x));
  if (i > 0) add(u.origin + "/" + segs.slice(0, i).join("/") + "/");                 // /webtoon/serie/chapter-12 → /webtoon/serie/
  const chapSeg = i >= 0 ? segs[i] : segs[segs.length - 1] || "";
  const slug = chapSeg.replace(/[-_]?(?:chapter|chapitre|chap|ch)[-_]?\d.*$/i, "").replace(/^\d+-/, "");
  if (slug && slug.length > 3) { add(u.origin + "/manga/" + slug + "/"); add(u.origin + "/series/" + slug + "/"); add(u.origin + "/" + slug + "/"); }
  if (i > 0 && segs[i - 1].length > 3) { add(u.origin + "/manga/" + segs[i - 1] + "/"); add(u.origin + "/series/" + segs[i - 1] + "/"); }
  return list.slice(0, 6);
}
function chaptersIn(html, base, words) {
  const nums = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    let href = m[1]; try { href = decodeURIComponent(new URL(href, base).pathname).toLowerCase(); } catch { continue; }
    // On garde seulement les liens qui parlent de CETTE série (pas les « dernières sorties » d'autres séries)
    const hits = words.filter(w => href.includes(w)).length;
    if (words.length && hits < Math.min(2, words.length)) continue;
    const c = href.match(CH_IN_URL) || m[2].replace(/<[^>]+>/g, " ").match(/(?:chapter|chapitre|ch\.?|episode)\s*0*(\d{1,4}(?:\.\d)?)/i);
    if (c) nums.push(num(c[1].replace("-", ".")));
  }
  return nums;
}
async function madaraAjax(page, html) {
  if (!/wp-manga|manga-chapters-holder|madara/i.test(html)) return "";
  const a = await get(page.replace(/\/?$/, "/") + "ajax/chapters/", { method: "POST", headers: { "X-Requested-With": "XMLHttpRequest", "Referer": page } });
  if (a.status === 200 && a.body.length > 200) return a.body;
  const id = (html.match(/data-id=["'](\d+)["']/) || html.match(/manga_id["']?\s*[:=]\s*["']?(\d+)/) || [])[1];
  if (!id) return "";
  const origin = new URL(page).origin;
  const b = await get(origin + "/wp-admin/admin-ajax.php", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest", "Referer": page }, body: "action=manga_get_chapters&manga=" + id });
  return b.status === 200 ? b.body : "";
}
async function checkPage(s, before, floor) {
  const words = slugWords(s);
  let sawBlock = false, tried = 0;
  for (const page of pageCandidates(s, before.page)) {
    if (tried++) await sleep(800);
    const p = await get(page);
    if (blocked(p)) { sawBlock = true; break; } // même site : inutile d'insister
    if (p.status !== 200 || p.body.length < 1500) continue;
    let nums = chaptersIn(p.body, p.url, words);
    if (nums.length < 2) { const extra = await madaraAjax(p.url, p.body); if (extra) nums = nums.concat(chaptersIn(extra, p.url, words)); }
    // Garde-fous : au moins 2 chapitres trouvés, et pas de numéro absurde
    nums = nums.filter(n => n > 0 && n <= Math.max(floor, 1) + 60);
    if (nums.length < 2) continue;
    const latest = Math.max(...nums);
    if (floor && latest < floor - 5) continue; // page d'une autre série ou d'une autre version
    return { ok: true, latest, page: p.url };
  }
  return { ok: false, blocked: sawBlock, note: sawBlock ? "Le site bloque les robots" : tried ? "Page de la série introuvable" : "" };
}

// ---------- 1 bis) Sites miroirs qui acceptent les robots ----------
// Quand ton site bloque, on lit la même série sur un autre site de lecture.
const MIRRORS = ["https://www.mgeko.cc/manga/{slug}/", "https://kingofshojo.com/manga/{slug}/"];
function mirrorSlugs(s) {
  const out = [];
  const add = x => { x = (x || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, ""); if (x.length > 3 && !out.includes(x)) out.push(x); };
  add(s.title.normalize("NFD").replace(/[’']/g, "").replace(/[^A-Za-z0-9]+/g, "-"));
  add(s.title.normalize("NFD").replace(/[’']/g, "-").replace(/[^A-Za-z0-9-]+/g, "-"));
  try {
    const segs = new URL(s.url || s.template.replace("{n}", 1)).pathname.split("/").filter(Boolean);
    const i = segs.findIndex(x => CH_IN_URL.test(x));
    if (i > 0) { const g = segs[i - 1]; add(g); add(g.replace(/-\d+$/, "")); add(g.replace(/-(manhwa|manhua|webtoon|comic)-?[a-z0-9]*$/, "")); }
  } catch {}
  return out.slice(0, 4);
}
async function checkMirrors(s, before, floor) {
  const words = slugWords(s);
  const pages = before.mirror ? [before.mirror] : [];
  for (const m of MIRRORS) for (const sl of mirrorSlugs(s)) { const u = m.replace("{slug}", sl); if (!pages.includes(u)) pages.push(u); }
  for (const page of pages.slice(0, 9)) {
    if (new URL(page).hostname === new URL(s.url || s.template).hostname) continue;
    const p = await get(page);
    await sleep(700);
    if (blocked(p) || p.status !== 200 || p.body.length < 1500) continue;
    let nums = chaptersIn(p.body, p.url, words).filter(n => n > 0 && n <= Math.max(floor, 1) + 60);
    if (nums.length < 2) continue;
    const latest = Math.max(...nums);
    if (floor && latest < floor - 5) continue;
    return { ok: true, latest, mirror: p.url };
  }
  return { ok: false };
}

// ---------- 2) Le chapitre suivant existe-t-il ? ----------
function chapterPageOk(p, n) {
  if (p.status !== 200 || p.body.length < 1500 || blocked(p)) return false;
  const finalUrl = decodeURIComponent(p.url).toLowerCase();
  if (!new RegExp("(chapter|chapitre|chap|ch)[-_]?0*" + n + "(?!\\d)").test(finalUrl)) return false; // redirigé ailleurs = pas de chapitre
  return new RegExp("(chapter|chapitre|ch\\.?)\\s*0*" + n + "(?!\\d)", "i").test(p.body);
}
async function checkNext(s, start) {
  const base = await get(s.template.replace("{n}", start));
  if (blocked(base)) return { ok: false, blocked: true, note: "Le site bloque les robots" };
  if (!chapterPageOk(base, start)) return { ok: false, note: "Chapitre " + start + " introuvable sur le site" };
  let latest = start;
  for (let n = start + 1; n <= start + 10; n++) {
    await sleep(1500);
    const p = await get(s.template.replace("{n}", n));
    if (!chapterPageOk(p, n)) break;
    latest = n;
  }
  return { ok: true, latest };
}

// ---------- 3) MangaUpdates (seulement les nouvelles sorties) ----------
async function mu(path, body) {
  try {
    const r = await fetch(MU + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "User-Agent": "ma-pile-manhwa (GitHub Actions)" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
const norm = t => String(t).toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, " ").trim();
function muIdOf(v) { if (!v) return null; const t = String(v).trim(); return /^\d+$/.test(t) ? Number(t) : parseInt(t, 36); }
async function findMU(s) {
  const res = await mu("/series/search", { search: s.title, perpage: 15 });
  const list = ((res && res.results) || []).filter(x => x.record && x.record.series_id);
  if (!list.length) return null;
  const want = norm(s.title), ch = num(s.chapter);
  const titleScore = x => { const a = norm(x.hit_title || ""), b = norm(x.record.title || ""); return a === want || b === want ? 3 : (a.includes(want) || b.includes(want) || want.includes(b)) ? 2 : 1; };
  const closeness = x => { const l = num(x.record.latest_chapter); return ch && l ? -Math.abs(Math.log((l + 1) / (ch + 1))) : -5; };
  const typeScore = x => /manhwa|manhua|webtoon/i.test(x.record.type || "") ? 1 : 0;
  list.sort((a, b) => (titleScore(b) - titleScore(a)) || (closeness(b) - closeness(a)) || (typeScore(b) - typeScore(a)));
  return list[0].record.series_id;
}
async function muLatest(id) {
  let latest = 0;
  const rel = await mu("/releases/search", { search: String(id), search_type: "series", perpage: 20, orderby: "date" });
  for (const x of (rel && rel.results) || []) {
    const n = num(String(x.record?.chapter || "").split(/[-–]/).pop());
    if (n > latest) latest = n;
  }
  if (!latest) { const ser = await mu("/series/" + id); latest = num(ser?.latest_chapter); }
  return latest;
}
async function checkMU(s, before, floor, prevRaw) {
  // L'identifiant trouvé la première fois est gardé : on ne recherche plus la série à chaque passage
  const id = muIdOf(s.mu) || before.muId || await findMU(s);
  if (!id) return { ok: false, note: "Série introuvable sur MangaUpdates" };
  const raw = await muLatest(id);
  if (!raw) return { ok: false, muId: id, note: "Aucune sortie trouvée sur MangaUpdates" };
  let latest;
  const jump = raw - prevRaw;
  if (prevRaw) latest = jump > 0 && jump <= 5 ? floor + jump : floor;   // +1 sortie sur MangaUpdates = +1 chapitre (un saut énorme = erreur, ignoré)
  else latest = raw >= floor && raw <= floor + 3 ? raw : floor;       // premier passage : on ne croit MangaUpdates que s'il est cohérent
  return { ok: true, latest, muId: id, muRaw: raw };
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const suivi = await readJson("suivi.json", []);
const prev = await readJson("nouveautes.json", { series: {}, events: [] });
const out = { updated: new Date().toISOString(), v: V, series: {}, events: prev.events || [] };

for (const s of suivi) {
  const before = prev.series?.[s.id] || {};
  // Point de départ : ton chapitre, ou le dernier chapitre déjà CONFIRMÉ sur le site.
  // Les anciennes estimations MangaUpdates ne comptent plus (c'est ce qui créait des faux « dispo »).
  let confirmed = before.v === V || before.source === "site" || before.source === "page" ? num(before.latest) : 0, prevRaw = before.v === V ? num(before.muRaw) : 0;
  if (!confirmed && before.source === "mangaupdates" && before.muRaw) { // passage depuis l'ancienne version : on recalcule sans l'estimation gonflée
    const b = before.muBase || {};
    confirmed = b.mu ? num(b.ch) + Math.max(0, num(before.muRaw) - num(b.mu)) : num(before.muRaw);
    prevRaw = num(before.muRaw);
  }
  const floor = Math.max(num(s.chapter), confirmed);
  let r = await checkPage(s, before, floor), source = "page";
  const siteNote = r.ok ? "" : r.note;
  if (!r.ok && !r.blocked && s.template && floor > 0) { const n = await checkNext(s, floor); if (n.ok) { r = n; source = "site"; } else if (n.blocked) r.blocked = true; }
  if (!r.ok) { const m = await checkMirrors(s, before, floor); if (m.ok) { r = m; source = "miroir"; r.note = siteNote ? siteNote + " · lu sur " + new URL(m.mirror).hostname.replace(/^www\./, "") : ""; } }
  if (!r.ok) { r = await checkMU(s, before, floor, prevRaw); source = "mangaupdates"; r.note = [siteNote, "MangaUpdates utilisé, à vérifier", r.note].filter(Boolean).join(" · "); }
  const latest = r.ok ? Math.max(r.latest, floor) : floor;
  out.series[s.id] = { title: s.title, latest, source: r.ok ? source : "", page: r.page || before.page || null, mirror: r.mirror || before.mirror || null, muId: r.muId || before.muId || null, muRaw: r.muRaw || null, v: V, note: r.note || "", checked: out.updated };
  if (r.ok && latest > floor) {
    const link = s.template ? s.template.replace("{n}", latest) : (r.page || s.url || "");
    if (!out.events.some(e => e.id === s.id && e.chapter === latest)) out.events.unshift({ id: s.id, title: s.title, chapter: latest, date: out.updated, link, source });
  }
  console.log(`${s.title}: ${latest || "?"} (${out.series[s.id].source || "aucune source"}${r.page ? " " + r.page : ""}) ${r.note || ""}`);
  await sleep(1000);
}
out.events = out.events.slice(0, 60);

await writeFile("nouveautes.json", JSON.stringify(out, null, 1) + "\n");
const items = out.events.map(e => `<item><title>${esc(e.title)} : chapitre ${e.chapter} disponible</title><link>${esc(e.link)}</link><guid isPermaLink="false">${esc(e.id)}-${e.chapter}</guid><pubDate>${new Date(e.date).toUTCString()}</pubDate></item>`).join("\n");
await writeFile("feed.xml", `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Ma pile manhwa : nouveaux chapitres</title><link>https://gur-lm.github.io/Manhwas/</link><description>Nouveaux chapitres de mes séries suivies</description>
${items}
</channel></rss>
`);
