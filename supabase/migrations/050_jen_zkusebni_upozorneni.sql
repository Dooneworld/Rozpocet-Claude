-- Testovací prostředí: upozornění jen zkušební.
--
-- notify_config.only_test = true (nastavuje se jen v testovací databázi: workflow migrací na větvi test
-- a kopie dat do testu) → databáze nepřipravuje upozornění na změny, čerpání ani nové roky/rozpočty,
-- odesílají se jen zkušební zprávy z Nastavení → Notifikace (Poslat zkušební e-mail / push).
-- V ostré databázi zůstává false, chování beze změny.

alter table public.notify_config add column if not exists only_test boolean not null default false;

create or replace function public.notify_tick() returns void
language plpgsql security definer set search_path = public as $$
declare
    c public.notify_config;
begin
    select * into c from notify_config where id;
    if not coalesce(c.only_test, false) then
        perform notify_build();
    end if;
    if c.endpoint = '' then return; end if;
    if c.vapid_public <> '' and not exists (
        select 1 from notify_outbox
         where sent_at is null and attempts < 5
           and (claimed_at is null or claimed_at < now() - interval '5 minutes')) then
        return;
    end if;
    execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 30000)'
        using c.endpoint, jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', c.secret);
end $$;

revoke execute on function public.notify_tick() from public, anon, authenticated;
