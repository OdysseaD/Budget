// Supabase Edge Function "bank": the owner's bank accounts, read-only, via Enable Banking.
// Adapted from github.com/annabalaguy/echeancier (with her OK).
// Secrets (Supabase > Edge Functions > Secrets): EB_APP_ID, EB_PRIVATE_KEY (content of the .pem), ALLOWED_USER_ID.
// The private key never leaves Supabase; the app only receives the operations and balances of the signed-in owner.
// Operation ids are built exactly like the Mac script (budget_sync.py), so nothing is ever counted twice.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { importPKCS8, SignJWT } from "npm:jose@5.9.6";

const EB = "https://api.enablebanking.com";
const APP_ID = Deno.env.get("EB_APP_ID") ?? "";
const KEY_PEM = (Deno.env.get("EB_PRIVATE_KEY") ?? "").replace(/\\n/g, "\n");
const ALLOWED = (Deno.env.get("ALLOWED_USER_ID") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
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
        const label = `${acc.name ?? ""} ...${acc.last4 ?? ""}`;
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
