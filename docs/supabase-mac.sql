-- Budget : liaison avec ton Mac (opérations bancaires, note « liquide », copie vers l'Excel).
-- À exécuter UNE fois, après supabase.sql : Supabase > SQL Editor > New query > coller > Run.
-- Ré-exécutable sans risque (rien n'est effacé).
--
-- Principe : ton Mac ne se connecte jamais à ton compte. Il a seulement un « jeton » secret,
-- créé par l'appli, qui lui permet UNIQUEMENT de déposer des opérations et ta note dans une
-- boîte aux lettres, et de lire les demandes de copie vers l'Excel. Il ne peut rien lire d'autre.
-- Seule l'empreinte du jeton est gardée ici (comme un mot de passe).

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.budget_inbox (
  id         bigserial primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind       text not null check (kind in ('operations','liquide','export','sync')),
  payload    jsonb not null,
  created_at timestamptz not null default now(),
  done_at    timestamptz,
  result     text
);
create index if not exists budget_inbox_user on public.budget_inbox(user_id, done_at);

create table if not exists public.budget_mac_link (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);

revoke all on public.budget_inbox, public.budget_mac_link from anon, authenticated;
grant select, insert, update on public.budget_inbox to authenticated;
grant usage on sequence public.budget_inbox_id_seq to authenticated;
grant select, insert, update on public.budget_mac_link to authenticated;

alter table public.budget_inbox enable row level security;
alter table public.budget_mac_link enable row level security;
drop policy if exists "own inbox: read" on public.budget_inbox;
drop policy if exists "own inbox: export request" on public.budget_inbox;
drop policy if exists "own inbox: mark done" on public.budget_inbox;
create policy "own inbox: read" on public.budget_inbox for select using (auth.uid() = user_id);
create policy "own inbox: export request" on public.budget_inbox for insert with check (auth.uid() = user_id and kind in ('export','sync'));
create policy "own inbox: mark done" on public.budget_inbox for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "own link" on public.budget_mac_link;
create policy "own link" on public.budget_mac_link for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Le Mac : qui est derrière ce jeton ?
create or replace function public.budget_mac_user(p_token text) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid;
begin
  if p_token is null or length(p_token) < 32 then raise exception 'jeton invalide'; end if;
  select user_id into u from public.budget_mac_link where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
  if u is null then raise exception 'jeton inconnu'; end if;
  return u;
end $$;

-- Le Mac dépose le dernier fichier d'opérations ou le texte de la note (remplace ce qui attendait encore).
create or replace function public.budget_mac_push(p_token text, p_kind text, p_payload jsonb) returns bigint
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token); i bigint;
begin
  if p_kind not in ('operations','liquide') then raise exception 'type refusé'; end if;
  if pg_column_size(p_payload) > 3000000 then raise exception 'trop volumineux'; end if;
  delete from public.budget_inbox where user_id = u and kind = p_kind and done_at is null;
  insert into public.budget_inbox(user_id, kind, payload) values (u, p_kind, p_payload) returning id into i;
  delete from public.budget_inbox where user_id = u and done_at < now() - interval '60 days';
  return i;
end $$;

-- Le Mac lit les demandes de copie vers l'Excel qui attendent.
create or replace function public.budget_mac_exports(p_token text)
returns table(id bigint, payload jsonb, created_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token);
begin
  return query select b.id, b.payload, b.created_at from public.budget_inbox b
    where b.user_id = u and b.kind = 'export' and b.done_at is null order by b.id;
end $$;

-- Le Mac lit toutes les demandes qui attendent (Excel, « Synchroniser maintenant »).
create or replace function public.budget_mac_requests(p_token text)
returns table(id bigint, kind text, payload jsonb, created_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token);
begin
  return query select b.id, b.kind, b.payload, b.created_at from public.budget_inbox b
    where b.user_id = u and b.kind in ('export','sync') and b.done_at is null order by b.id;
end $$;

-- Le Mac dit ce qu'il a fait d'une demande.
create or replace function public.budget_mac_done(p_token text, p_id bigint, p_result text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token);
begin
  update public.budget_inbox set done_at = now(), result = left(p_result, 500)
   where id = p_id and user_id = u and kind in ('export','sync');
end $$;

revoke all on function public.budget_mac_user(text) from public, anon, authenticated;
revoke all on function public.budget_mac_push(text, text, jsonb) from public;
revoke all on function public.budget_mac_exports(text) from public;
revoke all on function public.budget_mac_done(text, bigint, text) from public;
revoke all on function public.budget_mac_requests(text) from public;
grant execute on function public.budget_mac_requests(text) to anon;
grant execute on function public.budget_mac_push(text, text, jsonb) to anon;
grant execute on function public.budget_mac_exports(text) to anon;
grant execute on function public.budget_mac_done(text, bigint, text) to anon;
