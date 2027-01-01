// Morning check: opens the app headless on a sealed copy of the owner's data (Supabase function "Bank", action "copie",
// fetched by the GitHub Action "Bank sync health") and prints what the home screen shows, so a wrong figure is spotted
// without asking the owner for screenshots.
//   node tools/surveillance.mjs <copie.json> <private key .pem> [--out vue.json] [--bilan AAAA-MM]
// --bilan adds the figures of a finished month and of the plan for the next one (monthly review, run on the 1st).
// The private key never goes in this repo. Nothing is sent anywhere: every request leaving the page is blocked.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { privateDecrypt, createDecipheriv, constants } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const [file, keyFile] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !/^--(out|bilan)$/.test(all[i - 1] || ""));
const outAt = process.argv.indexOf("--out");
const bilanAt = process.argv.indexOf("--bilan"), bilanYm = bilanAt > 0 ? process.argv[bilanAt + 1] : null;
if (!file || !keyFile) { console.error("usage: node tools/surveillance.mjs <copie.json> <cle.pem> [--out vue.json]"); process.exit(2); }

/* 1. open the sealed copy */
export function unseal(sealed, pem) {
  const key = privateDecrypt({ key: pem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed.key, "base64"));
  const box = Buffer.from(sealed.data, "base64"), tag = box.subarray(box.length - 16);
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  d.setAuthTag(tag);
  return JSON.parse(gunzipSync(Buffer.concat([d.update(box.subarray(0, box.length - 16)), d.final()])).toString("utf8"));
}
let sealed = JSON.parse(readFileSync(file, "utf8"));
if (sealed.copie) sealed = sealed.copie;
if (sealed.error) { console.error("Le serveur a répondu :", JSON.stringify(sealed)); process.exit(1); }
const copy = unseal(sealed, readFileSync(keyFile, "utf8"));
if (!copy.data) { console.error("Copie vide : aucune donnée de l'appli enregistrée en ligne."); process.exit(1); }

/* 2. serve the app from this repo, on this machine only */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/json", ".png": "image/png" };
const srv = createServer((q, r) => {
  const p = decodeURIComponent(new URL(q.url, "http://x").pathname);
  try { const b = readFileSync(join(root, p === "/" ? "index.html" : p.replace(/^\/+/, ""))); r.writeHead(200, { "Content-Type": types[extname(p)] || "text/html" }); r.end(b); }
  catch { r.writeHead(404); r.end(); }
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${srv.address().port}`;

/* 3. open it like the phone: Paris time, data in the browser storage, then the mailbox rows still waiting */
const require = createRequire(import.meta.url);
let pw; try { pw = require("playwright"); } catch { pw = require(join(process.env.NODE_PATH || "/opt/node22/lib/node_modules", "playwright")); }
const browser = await pw.chromium.launch();
const ctx = await browser.newContext({ timezoneId: "Europe/Paris", locale: "fr-FR", viewport: { width: 420, height: 900 }, serviceWorkers: "block" });
await ctx.route("**/*", (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()));
const errors = [];
const page = await ctx.newPage();
page.on("pageerror", (e) => errors.push(String(e.message || e)));
await page.goto(base + "/blank-for-storage");
await page.evaluate((d) => { localStorage.clear(); localStorage.setItem("budget.v1", JSON.stringify(d)); }, copy.data);
await page.goto(base + "/index.html");
await page.waitForFunction(() => window.__budget, null, { timeout: 30000 });
const view = await page.evaluate((inbox) => {
  const B = window.__budget, waiting = { operations: 0, paiement: 0, liquide: 0 };
  for (const r of inbox) waiting[r.kind] = (waiting[r.kind] || 0) + 1;
  let filed = null;
  if (inbox.length) { filed = B.applyInbox(inbox); B.autoPockets(); B.payReconcile(); B.autoCover(); B.invalidate(); } /* as the phone's commit() after reading the mailbox */
  B.render();
  const txt = (id) => (document.getElementById(id)?.innerText || "").replace(/\n{2,}/g, "\n").trim();
  const m0 = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  const prelevements = (B.allOps ? B.allOps() : []).filter((o) => /PRELEVEMENT/.test(o.label || "") && (o.date || "") >= m0).map((o) => `${o.date} ${String(o.label).replace(/^PRELEVEMENT EUROPEEN (\d+ )?DE: ?/, "").slice(0, 30)} ${o.amount} → ${o.cat}`);
  return { waiting, filed, treasury: B.treasuryNow(), today: txt("tab-today"), date: txt("today"), prelevements };
}, copy.inbox || []);
/* monthly review: the month's figures as the app computes them (budget, real, pocket-paid part), what comes next
   (plan proposal from the last 3 months, fixed costs, pockets, projects), and the history needed to guess
   irregular costs the owner may not have entered as projects (copro charges, taxes, yearly bills, deferred card). */
if (bilanYm) view.bilan = await page.evaluate((ym) => {
  const B = window.__budget, S = B.S, r2 = (x) => Math.round(x * 100) / 100, ops = B.allOps();
  const [y, m] = ym.split("-").map(Number), nx = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  const T = B.monthTrack(ym), bil = B.bilanOf(ym);
  const lignes = T.rows.filter((r) => r.total || r.budget).map((r) => ({ cat: r.name, groupe: r.group, prevu: r.budget, reel: r.reel, total: r.total, par_poche: r.pocket }));
  const line = (o) => `${o.d} ${String(o.cp || o.label).replace(/\s+/g, " ").slice(0, 45)} ${o.amount} → ${o.cat} (${o.via}, ${(S.accounts[o.acc] || {}).name || o.acc})`;
  const grosses = ops.filter((o) => o.d.slice(0, 7) === ym && o.amount <= -60 && o.cat !== "Interne").map(line);
  /* every expense of the month with its id: the review lists them, so a later check can spot operations that arrived after it */
  const operations = ops.filter((o) => o.d.slice(0, 7) === ym && o.amount < 0 && o.cat !== "Interne").sort((a, b) => (a.d < b.d ? -1 : 1))
    .map((o) => `${o.d} | ${String(o.cp || o.label).replace(/\s+/g, " ").slice(0, 40)} | ${o.amount} | ${o.cat} | ${o.id}`);
  /* what really left each pocket this month (its own bank lines), next to what the app says the pocket paid */
  const poches_reel = {};
  for (const t of S.tx) { const a = S.accounts[t.acc] || {}; if (a.ignore || (a.type !== "pocket" && a.type !== "shared") || String(t.date || t.vdate || "").slice(0, 7) !== ym) continue;
    const k = a.name || t.acc, p = (poches_reel[k] = poches_reel[k] || { entrees: 0, sorties: 0, lignes: [] }), v = Number(t.amount) || 0;
    if (v >= 0) p.entrees = r2(p.entrees + v); else { p.sorties = r2(p.sorties - v); p.lignes.push(`${t.date || t.vdate} ${String(t.label).slice(0, 35)} ${v}`) } }
  const poches_appli = {};
  for (const o of ops) if (o.d.slice(0, 7) === ym && o.amount < 0 && o.cat !== "Interne") { const who = o.via !== "Salaire" ? o.via : o.pocketCover ? (S.accounts[o.pocketCover.acc] || {}).name || o.pocketCover.acc : null;
    if (who) poches_appli[who] = r2((poches_appli[who] || 0) + (o.via !== "Salaire" ? -o.amount : Math.min(Number(o.pocketCover.amount) || 0, -o.amount))) }
  /* every line of the month with the kind of account it sits on, for the money-flow picture (visu-flux) */
  const flux_ops = ops.filter((o) => o.d.slice(0, 7) === ym).map((o) => { const a = S.accounts[o.acc] || {};
    return [o.d, r2(o.amount), o.cat || "", a.type === "card" ? "carte" : o.acc === "liquide" ? "liquide" : a.bank === "sg" ? "sg" : a.type === "main" ? "revolut" : a.type === "shared" ? "commune" : "poche", a.name || "", String(o.label || "").slice(0, 40)] });
  const autres = ops.filter((o) => o.d.slice(0, 7) === ym && o.amount < 0 && (!o.cat || o.cat === "Autres")).map(line);
  /* fixed costs month by month over the last 12 months: shows what is quarterly or yearly */
  const lo = `${y - 1}-${String(m).padStart(2, "0")}`, fixesNames = S.categories.filter((c) => c.group === "fixes").map((c) => c.name);
  const fixes12 = {};
  for (const o of ops) if (o.amount < 0 && fixesNames.includes(o.cat) && o.d.slice(0, 7) > lo) { const k = o.cat; (fixes12[k] = fixes12[k] || {})[o.d.slice(0, 7)] = r2(((fixes12[k] || {})[o.d.slice(0, 7)] || 0) - o.amount) }
  for (const h of S.history || []) if (fixesNames.includes(h.categorie) && h.mois > lo && h.reel) { const k = h.categorie; fixes12[k] = fixes12[k] || {}; if (fixes12[k][h.mois] == null) fixes12[k][h.mois] = h.reel }
  const syndic = ops.filter((o) => /SDC |SYNDIC|COPRO/i.test(o.label || "") && o.amount < 0).map(line);
  const mois = (S.months || []).map((x) => ({ mois: x.mois, vie_courante: x.vie_courante_sur_salaire, reste_sur_salaire: x.reste_sur_salaire }));
  for (const mm of B.liveMonths ? B.liveMonths() : []) { const k = mm.mois || mm.ym || mm; if (typeof k !== "string") continue; const t = B.monthTrack(k), f = B.monthFlow(k); mois.push({ mois: k, vie_courante: t.vie.reel, vie_prevue: t.vie.budget, reste_sur_salaire: f.reste }) }
  const fl = B.monthFlow(ym);
  return { mois: ym, suivant: nx, lignes, vie: T.vie, fixes: T.fixes, flux: fl,
    resume: { revenus: bil.income, depenses: bil.spent, epargne_nette: bil.total, assurance_vie_marches: bil.avGain, poches: bil.pockets },
    grosses_depenses: grosses, operations, poches_reel, poches_appli, flux_ops, non_classees: autres, charges_fixes_12_mois: fixes12, syndic, historique_mois: mois,
    proposition_mois_suivant: B.prepRows(nx).map((r) => ({ cat: r.name, prevu_avant: r.plan, moyenne_3_mois: r.avg, proposition: r.prop })),
    deja_pris_mois_suivant: B.prepBase(nx), projets: S.projects, epargne_releves: (S.savings || []).slice(-3), dernier_salaire: ops.filter((o) => o.cat === "Salaire" && o.amount > 500).map((o) => `${o.d} ${o.amount}`).sort().slice(-3) };
}, bilanYm);
await browser.close(); srv.close();

/* 4. simple red flags; the morning check reads the rest */
const flags = [];
const t = view.treasury || {};
for (const [k, v] of Object.entries(t)) if (typeof v === "number" && v < -0.5 && !/card|carte/i.test(k)) flags.push(`${k} négatif : ${v.toFixed(2)}`);
const ageH = (s) => (s ? (Date.now() - Date.parse(s)) / 36e5 : null);
if (ageH(copy.updated_at) > 48) flags.push(`appli pas ouverte depuis ${Math.round(ageH(copy.updated_at) / 24)} jours (données en ligne du ${copy.updated_at})`);
/* warnings the phone would show (the render above already read the waiting mailbox, like the phone does once opened) */
for (const w of ["pas relue", "n'a rien apporté", "injoignable", "Reconnecte-toi", "Aucune nouvelle opération SG"]) if ((view.today || "").includes(w)) flags.push(`message d'alerte à l'écran : « ${w} »`);
if (errors.length) flags.push(`erreurs dans l'appli : ${errors.slice(0, 3).join(" | ")}`);
const out = { copie_du: copy.at, donnees_enregistrees_le: copy.updated_at, rev: copy.rev, ...view, erreurs: errors, alertes_controle: flags };
const s = JSON.stringify(out, null, 1);
if (outAt > 0) writeFileSync(process.argv[outAt + 1], s);
console.log(s);
