-- Budget : synchro bancaire depuis l'appli (fonction « bank »), comme dans l'Échéancier d'Anna.
-- À exécuter UNE fois, après supabase.sql et supabase-mac.sql : SQL Editor > New query > coller > Run.
-- Ré-exécutable sans risque.
--
-- bank_links : tes accès bancaires (numéro de session Enable Banking et liste des comptes).
-- Ils ne servent à rien sans la clé privée, qui reste dans les secrets de la fonction.
-- Personne ne les lit par l'appli : seule la fonction (rôle service_role) y a accès.

create table if not exists public.bank_links (
  id          bigserial primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  state       text not null,
  aspsp       text not null,
  status      text not null default 'pending',   -- pending | ok | expired | replaced
  session_id  text,
  accounts    jsonb,
  valid_until timestamptz,
  created_at  timestamptz not null default now()
);
create table if not exists public.bank_syncs (
  id      bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  at      timestamptz not null default now()
);
alter table public.bank_links enable row level security;
alter table public.bank_syncs enable row level security;
revoke all on public.bank_links, public.bank_syncs from anon, authenticated;
-- le projet n'expose pas les nouvelles tables : la fonction doit recevoir ses droits explicitement
grant select, insert, update on public.bank_links, public.bank_syncs to service_role;
grant usage, select on sequence public.bank_links_id_seq, public.bank_syncs_id_seq to service_role;

-- Reprise des accès déjà faits sur le Mac (sessions.json), pour ne pas refaire la validation bancaire.
-- Appelée une fois par le Mac avec son code secret (voir supabase-mac.sql).
create or replace function public.budget_mac_bank_import(p_token text, p_banks jsonb) returns int
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token); b jsonb; n int := 0;
begin
  for b in select * from jsonb_array_elements(p_banks) loop
    if coalesce(b->>'session_id','') = '' or coalesce(b->>'aspsp','') = '' then continue; end if;
    update public.bank_links set status = 'replaced' where user_id = u and aspsp = b->>'aspsp' and status = 'ok';
    insert into public.bank_links(user_id, state, aspsp, status, session_id, accounts, valid_until)
      values (u, 'mac', b->>'aspsp', 'ok', b->>'session_id', coalesce(b->'accounts','[]'::jsonb), nullif(b->>'valid_until','')::timestamptz);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.budget_mac_bank_import(text, jsonb) from public;
grant execute on function public.budget_mac_bank_import(text, jsonb) to anon;
