-- Budget : paiements Apple Pay en temps réel (raccourci iPhone « Transaction »).
-- À exécuter UNE fois, après supabase-mac.sql : SQL Editor > New query > coller > Run. Ré-exécutable sans risque.
--
-- Le raccourci de ton iPhone envoie, à chaque paiement Apple Pay, le montant, le commerçant et la carte,
-- avec le même code secret que ton Mac. Il ne peut rien lire. L'appli ajoute la dépense tout de suite,
-- puis la remplace par l'opération de la banque quand elle arrive (même montant, quelques jours après).

alter table public.budget_inbox drop constraint if exists budget_inbox_kind_check;
alter table public.budget_inbox add constraint budget_inbox_kind_check
  check (kind in ('operations','liquide','export','sync','paiement'));

create or replace function public.budget_pay(p_token text, p_amount text, p_merchant text, p_card text) returns bigint
language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.budget_mac_user(p_token); i bigint;
begin
  if (select count(*) from public.budget_inbox where user_id = u and kind = 'paiement' and created_at > now() - interval '1 day') >= 200
    then raise exception 'trop de paiements aujourd''hui'; end if;
  insert into public.budget_inbox(user_id, kind, payload)
    values (u, 'paiement', jsonb_build_object('amount', left(coalesce(p_amount,''), 40), 'merchant', left(coalesce(p_merchant,''), 120),
                                              'card', left(coalesce(p_card,''), 80), 'at', now()))
    returning id into i;
  return i;
end $$;
revoke all on function public.budget_pay(text, text, text, text) from public;
grant execute on function public.budget_pay(text, text, text, text) to anon;
