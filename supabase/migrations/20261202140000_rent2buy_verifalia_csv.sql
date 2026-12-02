alter table public.marketing_rent2buy_recovery
  add column source_kind text not null default 'historical_recovery'
    check (source_kind in ('historical_recovery', 'daily_discovery'));
alter table public.marketing_rent2buy_recovery_digests
  add column export_id uuid unique,
  add column delivery_state text not null default 'legacy'
    check (delivery_state in ('legacy', 'sending', 'retry', 'accepted', 'empty'));

create function public.claim_rent2buy_verifalia_csv(p_day date)
returns table (email text, batch_id uuid, batch_day date)
language plpgsql set search_path = '' as $$
declare
  selected_batch uuid;
  selected_day date;
  total integer;
begin
  perform pg_advisory_xact_lock(612012031);
  select d.export_id, d.summary_day into selected_batch, selected_day
    from public.marketing_rent2buy_recovery_digests d
    where d.delivery_state = 'retry' and d.summary_day <= p_day
    order by d.summary_day limit 1;
  if selected_batch is null then
    if exists (select 1 from public.marketing_rent2buy_recovery_digests d where d.summary_day = p_day) then
      return;
    end if;
    selected_batch := gen_random_uuid();
    selected_day := p_day;
    with candidates as (
      select r.email from public.marketing_rent2buy_recovery r
      where r.source_kind = 'daily_discovery' and r.export_id is null and r.verified_at is null
        and public.rent2buy_recovery_exclusion(r) is null
      order by r.received_at, r.email limit 500
    )
    update public.marketing_rent2buy_recovery r set export_id = selected_batch
    from candidates c where c.email = r.email;
    get diagnostics total = row_count;
    if total = 0 then return; end if;
    insert into public.marketing_rent2buy_recovery_digests
      (summary_day, covered_through, new_contacts, export_id, delivery_state)
    values (selected_day, now(), total, selected_batch, 'sending');
  else
    update public.marketing_rent2buy_recovery_digests d set delivery_state = 'sending'
    where d.summary_day = selected_day;
  end if;

  return query select r.email, selected_batch, selected_day
    from public.marketing_rent2buy_recovery r
    where r.export_id = selected_batch and r.verified_at is null
      and public.rent2buy_recovery_exclusion(r) is null
    order by r.email;
  if not found then
    update public.marketing_rent2buy_recovery_digests d set delivery_state = 'empty'
      where d.summary_day = selected_day;
  end if;
end;
$$;

revoke all on function public.claim_rent2buy_verifalia_csv(date) from public, anon, authenticated;
grant execute on function public.claim_rent2buy_verifalia_csv(date) to service_role;

create table public.marketing_rent2buy_daily_feed (
  id boolean primary key default true check (id),
  last_sequence bigint not null default 0
);
insert into public.marketing_rent2buy_daily_feed default values;
alter table public.marketing_rent2buy_daily_feed enable row level security;
revoke all on public.marketing_rent2buy_daily_feed from public, anon, authenticated;
grant select, update on public.marketing_rent2buy_daily_feed to service_role;
