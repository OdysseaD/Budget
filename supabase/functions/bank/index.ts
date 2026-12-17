// Supabase Edge Function "bank": the owner's bank accounts, read-only, via Enable Banking.
// Adapted from github.com/annabalaguy/echeancier (with her OK).
// Secrets (Supabase > Edge Functions > Secrets): EB_APP_ID, EB_PRIVATE_KEY (content of the .pem), ALLOWED_USER_ID.
// The scheduled run (docs/supabase-cron.sql) proves itself with a random code kept in the table budget_cron, which only
// the database and this function can read. The function checks every caller itself: "Enforce JWT verification" is off.
// The private key never leaves Supabase; the app only receives the operations and balances of the signed-in owner.
// Operation ids are built exactly like the Mac script (budget_sync.py), so nothing is ever counted twice.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { importPKCS8, SignJWT } from "npm:jose@5.9.6";

const EB = "https://api.enablebanking.com";
const APP_ID = Deno.env.get("EB_APP_ID") ?? "";
const KEY_PEM = (Deno.env.get("EB_PRIVATE_KEY") ?? "").replace(/\\n/g, "\n");
const ALLOWED = (Deno.env.get("ALLOWED_USER_ID") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/* balances: read once a week only (the bank allows about 4 unattended accesses a day; the app follows the
   balance between two reads with the operations), the same accounts as the Mac: SG current account, Revolut EUR */
const BAL_TYPES = ["ITAV", "CLAV", "OPAV", "XPCD", "ITBD", "CLBD"];
const BAL_DAYS = 7;
const ORIGIN = "https://odyssead.github.io";
const PER_DAY = 24; // fetches started by the owner (PSU present): a safety cap, not the bank background limit
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

class EbError extends Error { constructor(public status: number, public body: unknown) { super("Enable Banking " + status); } }
let keyP: Promise<CryptoKey> | null = null;
async function ebJwt() {
  keyP ??= importPKCS8(KEY_PEM, "RS256") as Promise<CryptoKey>;
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({}).setProtectedHeader({ alg: "RS256", typ: "JWT", kid: APP_ID })
    .setIssuer("enablebanking.com").setAudience("api.enablebanking.com").setIssuedAt(now).setExpirationTime(now + 3600).sign(await keyP);
}
/* PSU headers: the owner is using the app right now, so the bank limit on background fetches (about 4 a day) does not apply.
   Sent only for fetches the owner starts from the app, never for scheduled ones (Enable Banking FAQ). */
let psu: Record<string, string> = {};
async function eb(path: string, init: RequestInit = {}) {
  const r = await fetch(EB + path, { ...init, headers: { Authorization: "Bearer " + (await ebJwt()), "Content-Type": "application/json", ...psu } });
  const t = await r.text();
  let d: any; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 300) }; }
  if (!r.ok) throw new EbError(r.status, d);
  return d;
}
const must = <T extends { error: unknown }>(r: T) => { if (r.error) throw new Error("db: " + JSON.stringify(r.error)); return r; };
const isDay = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
/* same id as the Mac script: "<bank>|<entry_reference>", else bank|uid|date|amount|text */
function ident(bank: string, uid: string, t: any) {
  const ref = t.entry_reference ?? t.transaction_id;
  if (ref) return `${bank}|${ref}`;
  return [bank, uid, t.booking_date ?? "", t.transaction_amount?.amount ?? "", (t.remittance_information ?? []).join(" ")].join("|");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const cronCode = req.headers.get("x-cron-secret");
    if (cronCode) {
      const { data } = await admin.from("budget_cron").select("secret").eq("id", 1).maybeSingle();
      if (!data?.secret || data.secret !== cronCode) return json({ error: "forbidden" }, 403);
      return json(await scheduled(admin));
    }
    /* Public health check, read by a GitHub Action once a day so the morning check works with the Mac off.
       Says only WHEN the last scheduled run delivered and which banks answered; never amounts, labels or operations. */
    const peek = await req.clone().json().catch(() => ({}));
    if (peek?.action === "health") return json(await health(admin));
    if (peek?.action === "copie") return json(await copie(admin));
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return json({ error: "not_signed_in" }, 401);
    if (!ALLOWED.includes(user.id)) return json({ error: "forbidden" }, 403);
    if (!APP_ID || !KEY_PEM.includes("PRIVATE KEY")) return json({ error: "not_configured" }, 500);
    const body = await req.json().catch(() => ({}));
    const linksOf = async () => {
      const { data } = must(await admin.from("bank_links").select("aspsp,status,valid_until").eq("user_id", user.id).in("status", ["ok", "expired"]));
      return (data ?? []).map((x: any) => ({ bank: x.aspsp, status: x.status, valid_until: x.valid_until }));
    };

    if (body.action === "status") return json({ links: await linksOf() });

    if (body.action === "sync") {
      const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
      psu = {};
      if (ip) psu["Psu-Ip-Address"] = ip;
      psu["Psu-User-Agent"] = (req.headers.get("user-agent") ?? "Budget app").slice(0, 300);
      const { count } = must(await admin.from("bank_syncs").select("id", { count: "exact", head: true }).eq("user_id", user.id).gte("at", new Date(Date.now() - 864e5).toISOString()));
      if ((count ?? 0) >= PER_DAY) return json({ error: "limit", links: await linksOf() }, 429);
      must(await admin.from("bank_syncs").insert({ user_id: user.id }));
      const since = isDay(body.since) ? body.since : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
      const { data: links } = must(await admin.from("bank_links").select("*").eq("user_id", user.id).eq("status", "ok"));
      const out: any = { accounts: [], transactions: [], errors: [], fetched: new Date().toISOString().slice(0, 10) };
      for (const l of links ?? []) for (const acc of l.accounts ?? []) {
        const label = acc.label || `${acc.name ?? ""} ...${acc.last4 ?? ""}`;
        try {
          let bal: number | null = null;
          try {
            const b = await eb(`/accounts/${acc.uid}/balances`);
            for (const t of ["ITAV", "CLAV", "ITBD", "CLBD", "XPCD", "OTHR"]) {
              const x = (b.balances ?? []).find((y: any) => y.balance_type === t);
              if (x) { bal = Number(x.balance_amount.amount); break; }
            }
          } catch (_) { /* some accounts give no balance: the operations still come */ }
          out.accounts.push({ uid: acc.uid, bank: l.aspsp, name: label, balance: bal });
          /* banks keep different depths: on a 422 for a date too far back, step down instead of failing */
          const steps = [89, 30, 7].map((d) => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10));
          let from = since, ck: string | null = null, n = 0;
          while (n < 40) {
            n++;
            const q = new URLSearchParams({ date_from: from });
            if (ck) q.set("continuation_key", ck);
            let t: any;
            try { t = await eb(`/accounts/${acc.uid}/transactions?` + q); }
            catch (e) {
              const next = steps.find((d) => d > from);
              if (e instanceof EbError && e.status === 422 && !ck && next) { from = next; continue; }
              throw e;
            }
            for (const x of t.transactions ?? []) {
              if (x.status === "PDNG") continue; // pending: taken once booked
              const m = x.transaction_amount ?? {};
              const amt = Number(m.amount ?? 0) * (x.credit_debit_indicator === "DBIT" ? -1 : 1);
              out.transactions.push({
                id: ident(l.aspsp, acc.uid, x), uid: acc.uid, banque: l.aspsp, compte: label,
                date: x.booking_date ?? x.transaction_date ?? "", date_valeur: x.value_date ?? "",
                montant: amt, devise: m.currency ?? "", statut: x.status ?? "",
                libelle: (x.remittance_information ?? []).join(" "),
                contrepartie: (amt < 0 ? x.creditor?.name : x.debtor?.name) ?? "",
              });
            }
            ck = t.continuation_key ?? null;
            if (!ck) break;
          }
        } catch (e) {
          const st = e instanceof EbError ? e.status : 0;
          out.errors.push({ bank: l.aspsp, account: label, status: st });
          // only an authorisation refusal means the consent is gone (a 422 is a bad request)
          if (st === 401 || st === 403) await admin.from("bank_links").update({ status: "expired" }).eq("id", l.id);
        }
      }
      out.links = await linksOf();
      return json(out);
    }
    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "bank_error", status: e instanceof EbError ? e.status : 500, detail: e instanceof EbError ? e.body : String((e as Error).message ?? e) }, 502);
  }
});

/* The scheduled run (pg_cron, twice a day): what the Mac did. Operations of the last 10 days for every access marked "ok"
   (an access set to "paused" is left alone), dropped into the app's mailbox exactly like the Mac's deposit, as rows the app
   files itself (same ids, account labels and pocket rules as the Mac). No PSU headers: these are the unattended accesses. */
async function scheduled(admin: any) {
  psu = {};
  if (!APP_ID || !KEY_PEM.includes("PRIVATE KEY") || !ALLOWED.length) return { error: "not_configured" };
  const user = ALLOWED[0];
  const today = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
  const { data: links } = must(await admin.from("bank_links").select("*").eq("user_id", user).eq("status", "ok").order("id"));
  const rows: any[] = [], errors: any[] = [], soldes: Record<string, number> = {}, dates: Record<string, string> = {};
  let changed = false;
  for (const l of links ?? []) for (const acc of l.accounts ?? []) {
    const label = acc.label || `${acc.name ?? ""} ...${acc.last4 ?? ""}`;
    try {
      let ck: string | null = null, n = 0;
      while (n++ < 40) {
        const q = new URLSearchParams({ date_from: since });
        if (ck) q.set("continuation_key", ck);
        const t = await eb(`/accounts/${acc.uid}/transactions?` + q);
        for (const x of t.transactions ?? []) {
          if (x.status === "PDNG") continue;
          const m = x.transaction_amount ?? {};
          const amt = Number(m.amount ?? 0) * (x.credit_debit_indicator === "DBIT" ? -1 : 1);
          rows.push({ id: ident(l.aspsp, acc.uid, x), uid: acc.uid, banque: l.aspsp, compte: label,
            date: x.booking_date ?? x.transaction_date ?? "", date_valeur: x.value_date ?? "", montant: amt.toFixed(2),
            devise: m.currency ?? "", statut: x.status ?? "", libelle: (x.remittance_information ?? []).join(" "),
            contrepartie: (amt < 0 ? x.creditor?.name : x.debtor?.name) ?? "", recupere_le: today });
        }
        ck = t.continuation_key ?? null;
        if (!ck) break;
      }
      const wants = (l.aspsp === "Revolut" && (acc.currency ?? "EUR") === "EUR") || (l.aspsp !== "Revolut" && (acc.type ?? "CACC") === "CACC");
      /* every bank: balance read on the morning run (the morning check compares the app with it). Per account that is
         2 fetches + 1 balance a day, under the ~4 background accesses a bank allows. Evening run: no balance read. */
      const balDays = new Date().getUTCHours() < 12 ? 1 : BAL_DAYS;
      if (wants && (!acc.bal_on || (Date.parse(today) - Date.parse(acc.bal_on)) / 864e5 >= balDays)) {
        try {
          const b = await eb(`/accounts/${acc.uid}/balances`);
          const x = BAL_TYPES.map((t) => (b.balances ?? []).find((y: any) => y.balance_type === t)).find(Boolean) ?? (b.balances ?? [])[0];
          if (x) { soldes[label] = Math.round(Number(x.balance_amount.amount) * 100) / 100; dates[label] = today; acc.bal_on = today; changed = true; }
        } catch (_) { /* no balance this time: the operations still came */ }
      }
    } catch (e) {
      const st = e instanceof EbError ? e.status : 0;
      errors.push({ bank: l.aspsp, account: label, status: st, detail: e instanceof EbError ? e.body : String(e) });
    }
  }
  if (changed) for (const l of links ?? []) must(await admin.from("bank_links").update({ accounts: l.accounts }).eq("id", l.id));
  const payload: any = { rows, at: new Date().toISOString(), source: "serveur", errors };
  if (Object.keys(soldes).length) { payload.soldes = soldes; payload.dates = dates; }
  must(await admin.from("budget_inbox").insert({ user_id: user, kind: "operations", payload }));
  return { ok: true, rows: rows.length, errors: errors.length, balances: Object.keys(soldes).length };
}

async function health(admin: any) {
  const user = ALLOWED[0];
  if (!user) return { error: "not_configured" };
  const { data: last } = must(await admin.from("budget_inbox").select("created_at,done_at,payload").eq("user_id", user)
    .eq("kind", "operations").eq("payload->>source", "serveur").order("id", { ascending: false }).limit(1));
  const r = (last ?? [])[0];
  const { data: links } = must(await admin.from("bank_links").select("aspsp,status,valid_until").eq("user_id", user));
  return {
    now: new Date().toISOString(),
    last_run: r?.created_at ?? null,                 // when the server last delivered operations
    read_by_app: r?.done_at ?? null,                 // when the app picked them up (null: not opened since)
    rows: r ? (r.payload?.rows ?? []).length : null,
    errors: r ? (r.payload?.errors ?? []).map((e: any) => ({ bank: e.bank, status: e.status })) : null,
    banks: (links ?? []).map((l: any) => ({ bank: l.aspsp, status: l.status, valid_until: l.valid_until })),
  };
}

/* Sealed copy for the morning check (GitHub Action "Bank sync health"): the app's data as the phone last saved it, plus what
   still waits in the mailbox, so the check can open the app exactly as the owner will see it and spot a wrong figure alone.
   Locked with a public key: only the private key, kept outside the repo and outside Supabase, can open it. Anyone may ask,
   nobody else can read it. */
const SEAL_KEY = "MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAqnpCXjVtzn145B+386AS+/687bQSHxUe3Z2iFERbgBzewBSxTP9W4UVpvFC/elYeLbi0wlkjY9+CansbtX7k/wtHkGFOC5qIHNFC2KboKqRd/wC2vCecAuyDyjcwNWohDkkAdN7GmKkN83p5TAMcvVk6OqR3rcHrnNwA31mzFp0ts72WycYIoldPv8+PYQ6bgx2X0WiqgyxGAhaXYE3JZHaO9VlY6/fpILGtI0+lWKA2sSanlNf8i2HVZ8fYN7oRMK82455xKVqdRkCPv5K0zOq9p6cwv9dCnZuEGlDgwGdOTMFUQsmjG77lCplKwKTGOIU5ZX6NN+xCg0PeekLceT33UzML4HNVFgHRb0fcrfwNpJ8V/GkygbBe+ry0vEwIjApIdNhieqfdmGz1o8u8jJV/jiYRzKGZHCXaPoz+7mJs0xbMfK9p7qfXwfJ3DnPJ+kVOaMJBUNbp/n9BiNZoa4ifefEmcfUBAKw9FacDXC+v4Gwo3ltE2J2MWwzFGoHXAgMBAAE=";
async function copie(admin: any) {
  const user = ALLOWED[0];
  if (!user) return { error: "not_configured" };
  const { data: row } = must(await admin.from("echeancier").select("data,rev,updated_at").eq("user_id", user).maybeSingle());
  const { data: inbox } = must(await admin.from("budget_inbox").select("id,kind,payload,created_at").eq("user_id", user)
    .is("done_at", null).in("kind", ["operations", "liquide", "paiement"]).order("id"));
  const plain = new TextEncoder().encode(JSON.stringify({ at: new Date().toISOString(), rev: row?.rev ?? null,
    updated_at: row?.updated_at ?? null, data: row?.data ?? null, inbox: inbox ?? [] }));
  const zipped = new Uint8Array(await new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  const b64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
  const pub = await crypto.subtle.importKey("spki", Uint8Array.from(atob(SEAL_KEY), (c) => c.charCodeAt(0)), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, zipped));
  const key = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, pub, new Uint8Array(await crypto.subtle.exportKey("raw", aes))));
  return { v: 1, at: new Date().toISOString(), key: b64(key), iv: b64(iv), data: b64(box) };
}
