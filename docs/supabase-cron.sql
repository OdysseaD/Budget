-- Budget : synchro bancaire automatique par le serveur, 2 fois par jour (8 h et 17 h, heure de Paris en hiver).
-- Remplace la synchro du Mac : plus besoin que ton Mac soit allumé.
-- À exécuter UNE fois : Supabase > SQL Editor > New query > coller > Run. Ré-exécutable sans risque.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Un code au hasard, créé ici et jamais affiché : la tâche planifiée le montre à la fonction « bank » pour entrer.
create table if not exists public.budget_cron (id int primary key check (id = 1), secret text not null);
alter table public.budget_cron enable row level security;
revoke all on public.budget_cron from anon, authenticated;
grant select on public.budget_cron to service_role;
insert into public.budget_cron(id, secret) values (1, encode(extensions.gen_random_bytes(24), 'hex')) on conflict (id) do nothing;

-- La fonction écrit les relevés dans la boîte aux lettres de l'appli : il lui faut ce droit.
grant select, insert on public.budget_inbox to service_role;
grant usage on sequence public.budget_inbox_id_seq to service_role;

-- SG est en panne chez l'intermédiaire bancaire : on ne l'interroge pas tant qu'elle n'est pas reconnectée.
update public.bank_links set status = 'paused' where aspsp = 'Société Générale' and status = 'ok';

-- Les deux rendez-vous (heures en UTC : 7 h = 8 h à Paris en hiver, 9 h en été).
select cron.unschedule(jobname) from cron.job where jobname like 'budget-banque-%';
select cron.schedule('budget-banque-matin', '0 7 * * *', $$
  select net.http_post(
    url := 'https://gqoeiacahpcikjetlokr.supabase.co/functions/v1/Bank',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select secret from public.budget_cron where id = 1)),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000)
$$);
select cron.schedule('budget-banque-soir', '0 16 * * *', $$
  select net.http_post(
    url := 'https://gqoeiacahpcikjetlokr.supabase.co/functions/v1/Bank',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select secret from public.budget_cron where id = 1)),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000)
$$);

-- Pour vérifier : select * from cron.job_run_details order by start_time desc limit 5;
-- Pour arrêter : select cron.unschedule('budget-banque-matin'); select cron.unschedule('budget-banque-soir');
-- Quand SG sera reconnectée (sur le Mac puis « transferer-banques »), elle repasse toute seule en « ok ».

-- Contrôle du matin (copie scellée, fonction Bank action « copie ») : le serveur lit les données de l'appli.
grant select on public.echeancier to service_role;
