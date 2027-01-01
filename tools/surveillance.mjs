// Morning check: opens the app headless on a sealed copy of the owner's data (Supabase function "Bank", action "copie",
// fetched by the GitHub Action "Bank sync health") and prints what the home screen shows, so a wrong figure is spotted
// without asking the owner for screenshots.
//   node tools/surveillance.mjs <copie.json> <private key .pem> [--out vue.json]
// The private key never goes in this repo. Nothing is sent anywhere: every request leaving the page is blocked.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { privateDecrypt, createDecipheriv, constants } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const [file, keyFile] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const outAt = process.argv.indexOf("--out");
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
  if (inbox.length) { filed = B.applyInbox(inbox); B.autoPockets(); B.payReconcile(); B.autoCover(); B.monthEnds(); B.invalidate(); } /* as the phone's commit() after reading the mailbox */
  B.render();
  const txt = (id) => (document.getElementById(id)?.innerText || "").replace(/\n{2,}/g, "\n").trim();
  const m0 = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  const prelevements = (B.allOps ? B.allOps() : []).filter((o) => /PRELEVEMENT/.test(o.label || "") && (o.date || "") >= m0).map((o) => `${o.date} ${String(o.label).replace(/^PRELEVEMENT EUROPEEN (\d+ )?DE: ?/, "").slice(0, 30)} ${o.amount} → ${o.cat}`);
  /* coherence checks asked by Ulysse (01/01/2027): same rules everywhere, month ends recorded, reserves vs pockets of the month */
  const coh = [];
  try {
    const tr = B.treasuryNow() || {}, r2 = (x) => Math.round(x * 100) / 100;
    if (tr.bank && Math.abs(r2(tr.sg + tr.revolut + tr.poches) - tr.total) > 0.01) coh.push(`total de trésorerie ≠ SG + Revolut + poches (${tr.total})`);
    const today = new Date().toISOString().slice(0, 10), m0 = today.slice(0, 7) + "-01", prevEnd = new Date(Date.parse(m0) - 864e5).toISOString().slice(0, 10);
    if (today.slice(8, 10) !== "01" && !B.S.balances.some((b) => b.date === prevEnd)) coh.push(`fin de mois ${prevEnd} pas enregistrée dans la trésorerie`);
    const RES = ["Co-pro", "Cadeaux", "Casa Fond", "Vacanza Fondo", "Shopping Fond", "Risparmi"], PL = B.pocketLinks();
    for (const [k, a] of Object.entries(B.S.accounts)) { if (a.type !== "pocket" || a.ignore) continue; const month = (PL[k] || []).length && PL[k].every(B.isEnvelope), res = RES.includes(a.name);
      if (month === res) coh.push(`poche « ${a.name} » classée ${month ? "poche du mois" : "réserve"} (règle : ${res ? "réserve" : "poche du mois"})`); }
    const ym = today.slice(0, 7), prev = prevEnd.slice(0, 7);
    for (const m of [prev, ym]) { const F = B.monthFlow(m), T = B.monthTrack(m), spentRows = r2(T.rows.filter((r) => r.group === "vie" || r.group === "fixes").reduce((s, r) => s + r.total, 0));
      if (Math.abs(spentRows - F.spent) > 0.01) coh.push(`${m} : dépensé ${F.spent} ≠ somme des catégories ${spentRows}`);
      if (Math.abs(r2(F.sal + F.other - F.vie - F.poches - F.av) - F.reste) > 0.01) coh.push(`${m} : « ce que ton salaire a absorbé » ne se recoupe pas`); }
  } catch (e) { coh.push("recoupements impossibles : " + e.message); }
  return { waiting, filed, treasury: B.treasuryNow(), today: txt("tab-today"), date: txt("today"), prelevements, coherence: coh, reglages: { cle: !!B.S.settings.chanKey, faits: B.S.settings.chanDone || {} } };
}, copy.inbox || []);
await browser.close(); srv.close();

/* 4. simple red flags; the morning check reads the rest */
const flags = [];
const t = view.treasury || {};
for (const [k, v] of Object.entries(t)) if (typeof v === "number" && v < -0.5 && !/card|carte/i.test(k)) flags.push(`${k} négatif : ${v.toFixed(2)}`);
const ageH = (s) => (s ? (Date.now() - Date.parse(s)) / 36e5 : null);
if (ageH(copy.updated_at) > 48) flags.push(`appli pas ouverte depuis ${Math.round(ageH(copy.updated_at) / 24)} jours (données en ligne du ${copy.updated_at})`);
/* warnings the phone would show (the render above already read the waiting mailbox, like the phone does once opened) */
for (const w of ["pas relue", "n'a rien apporté", "injoignable", "Reconnecte-toi", "Aucune nouvelle opération SG"]) if ((view.today || "").includes(w)) flags.push(`message d'alerte à l'écran : « ${w} »`);
for (const c of view.coherence || []) flags.push("cohérence : " + c);
if (errors.length) flags.push(`erreurs dans l'appli : ${errors.slice(0, 3).join(" | ")}`);
/* orders agreed in the project chat (reglages.json): one the app has not applied a day after it was published = look why */
try {
  const pub = JSON.parse(readFileSync(join(root, "reglages.json"), "utf8")).orders || [];
  view.reglages.publies = pub.map((o) => o.id);
  if (!view.reglages.cle) flags.push("réglages : pas encore de clé dans les données (appli pas ouverte avec la dernière version)");
  for (const o of pub) { const f = view.reglages.faits[o.id];
    if (!f && ageH(o.at + "T12:00:00Z") > 24) flags.push(`réglage « ${o.id} » publié le ${o.at} pas encore appliqué`);
    if (f && f.skip && f.skip.length) flags.push(`réglage « ${o.id} » : laissé tel quel car déjà changé par Ulysse : ${f.skip.join(", ")}`); }
} catch {}
const out = { copie_du: copy.at, donnees_enregistrees_le: copy.updated_at, rev: copy.rev, ...view, erreurs: errors, alertes_controle: flags };
const s = JSON.stringify(out, null, 1);
if (outAt > 0) writeFileSync(process.argv[outAt + 1], s);
console.log(s);
