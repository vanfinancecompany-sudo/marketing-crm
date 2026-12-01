-- Store the confirmed audience separately from the worker's active recipient queue.
create table public.marketing_campaign_send_audience (
  send_id uuid not null references public.marketing_email_sends(id) on delete cascade,
  position integer not null check (position >= 0),
  customer_id text not null,
  email text not null,
  personalization jsonb not null,
  primary key (send_id, position)
);
alter table public.marketing_campaign_send_audience enable row level security;
revoke all on public.marketing_campaign_send_audience from public, anon, authenticated;
grant select, insert, delete on public.marketing_campaign_send_audience to service_role;

create function public.clear_campaign_send_audience()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status in ('cancelled', 'completed', 'partially_failed', 'failed') then
    delete from public.marketing_campaign_send_audience where send_id = new.id;
  end if;
  return new;
end;
$$;
create trigger clear_campaign_send_audience
after update of status on public.marketing_email_sends
for each row when (old.status is distinct from new.status)
execute function public.clear_campaign_send_audience();

create function public.confirm_campaign_send_audience(p_send_id uuid, p_token_hash text)
returns setof public.marketing_email_sends language plpgsql set search_path = '' as $$
declare
  v_send public.marketing_email_sends%rowtype;
  v_campaign public.marketing_campaigns%rowtype;
begin
  select * into v_send from public.marketing_email_sends where id = p_send_id for update;
  if not found or v_send.send_type <> 'production' or v_send.status <> 'preparing'
    or v_send.metadata->>'audience_mode' is distinct from 'frozen_batches'
    or v_send.confirmation_token_hash is null or v_send.confirmation_token_hash is distinct from p_token_hash
    or coalesce((v_send.metadata->>'token_expires_at')::timestamptz <= now(), true)
    or v_send.requested_count < 1 then return; end if;
  select * into v_campaign from public.marketing_campaigns where id = v_send.campaign_id for update;
  if not found or v_campaign.status <> 'ready'
    or v_campaign.updated_at is distinct from (v_send.metadata->'campaign_snapshot'->>'updated_at')::timestamptz
    or exists (select 1 from public.marketing_email_sends
      where campaign_id = v_send.campaign_id and send_type = 'production' and status = 'sending')
    or (select count(*) from public.marketing_campaign_send_audience where send_id = p_send_id)
        <> v_send.requested_count then return; end if;
  return query update public.marketing_email_sends
    set status = 'sending', confirmation_token_hash = null, started_at = now(),
        metadata = metadata || jsonb_build_object('dispatch_mode', 'queued_worker',
          'queue_state', 'queued', 'queued_at', now(), 'pending_count', v_send.requested_count)
    where id = p_send_id returning *;
end;
$$;

-- Match the existing contact-frequency trigger's normalized lookup at campaign scale.
create index if not exists marketing_email_production_normalized_email_idx
  on public.marketing_email_send_recipients (lower(btrim(email)), campaign_id) where send_type = 'production';
create index if not exists marketing_email_production_customer_campaign_idx
  on public.marketing_email_send_recipients (customer_id, campaign_id) where send_type = 'production';

create function public.stage_campaign_send_batch(p_send_id uuid)
returns integer language plpgsql set search_path = '' as $$
declare
  v_send public.marketing_email_sends%rowtype;
  v_recipient public.marketing_campaign_send_audience%rowtype;
  v_staged integer := 0;
  v_last_position integer;
begin
  select * into v_send from public.marketing_email_sends where id = p_send_id for update;
  if not found or v_send.status <> 'sending'
    or v_send.metadata->>'audience_mode' is distinct from 'frozen_batches'
    or exists (select 1 from public.marketing_email_send_recipients
      where send_id = p_send_id and status = 'pending') then return 0; end if;
  -- Retry after a transaction interruption starts from the same durable audience.
  for v_recipient in
    -- Keep each database reservation short while the worker drains 40 per scheduled run.
    select * from public.marketing_campaign_send_audience where send_id = p_send_id
      order by position limit 200
  loop
    begin
      if exists (
        select 1 from (
          select first_sent_at, provider_message_id, status
          from public.marketing_email_send_recipients
          where campaign_id = v_send.campaign_id and send_type = 'production'
            and customer_id = v_recipient.customer_id
          union all
          select first_sent_at, provider_message_id, status
          from public.marketing_email_send_recipients
          where campaign_id = v_send.campaign_id and send_type = 'production'
            and lower(btrim(email)) = v_recipient.email
        ) existing
        where first_sent_at is not null or provider_message_id is not null or status in
          ('pending', 'accepted', 'sent', 'delivered', 'opened', 'clicked', 'submission_unknown',
           'deferred', 'soft_bounced', 'hard_bounced', 'blocked', 'complained', 'unsubscribed')
      ) then raise unique_violation; end if;

      insert into public.marketing_email_send_recipients
        (send_id, campaign_id, send_type, customer_id, email, status, metadata)
      values (p_send_id, v_send.campaign_id, 'production', v_recipient.customer_id,
        v_recipient.email, 'pending', v_recipient.personalization);
    exception when unique_violation then
      -- The existing recipient reservation trigger also blocks recent sends in other campaigns.
      insert into public.marketing_email_send_recipients
        (send_id, campaign_id, send_type, customer_id, email, status, failure_reason)
      values (p_send_id, v_send.campaign_id, 'production', v_recipient.customer_id,
        v_recipient.email, 'skipped_duplicate', 'Already reserved, sent or within the contact frequency limit.');
    end;
    v_last_position := v_recipient.position;
    v_staged := v_staged + 1;
  end loop;
  delete from public.marketing_campaign_send_audience
    where send_id = p_send_id and position <= v_last_position;
  return v_staged;
end;
$$;

create function public.campaign_send_recipient_totals(p_send_id uuid)
returns table(total integer, pending integer, accepted integer, failed integer, unknown integer,
  suppressed integer, duplicates integer, finished integer)
language sql stable set search_path = '' as $$
  select count(*)::integer, count(*) filter (where status = 'pending')::integer,
    count(*) filter (where first_sent_at is not null or status in ('accepted','sent','delivered','opened','clicked'))::integer,
    count(*) filter (where status = 'failed')::integer,
    count(*) filter (where status = 'submission_unknown')::integer,
    count(*) filter (where status = 'skipped_suppressed')::integer,
    count(*) filter (where status = 'skipped_duplicate')::integer,
    count(*) filter (where status <> 'pending')::integer
  from public.marketing_email_send_recipients where send_id = p_send_id and send_type = 'production'
$$;

-- Serialize scheduled worker runs so concurrent invocations cannot bypass throttling or a pause.
create table public.marketing_campaign_worker_lease (
  singleton boolean primary key default true check (singleton),
  owner uuid,
  expires_at timestamptz
);
insert into public.marketing_campaign_worker_lease (singleton) values (true);
alter table public.marketing_campaign_worker_lease enable row level security;
revoke all on public.marketing_campaign_worker_lease from public, anon, authenticated;
grant select, update on public.marketing_campaign_worker_lease to service_role;

revoke all on function public.confirm_campaign_send_audience(uuid, text),
  public.stage_campaign_send_batch(uuid), public.campaign_send_recipient_totals(uuid)
  from public, anon, authenticated;
grant execute on function public.confirm_campaign_send_audience(uuid, text),
  public.stage_campaign_send_batch(uuid), public.campaign_send_recipient_totals(uuid) to service_role;


alter table public.marketing_campaign_worker_lease
  add column budget_date date,
  add column budget_used integer not null default 0;

create function public.reserve_campaign_provider_slot(p_owner uuid, p_daily_limit integer)
returns table(allowed boolean, resets_at timestamptz)
language plpgsql set search_path = '' as $$
declare
  v_day date := (clock_timestamp() at time zone 'UTC')::date;
begin
  if p_daily_limit < 1 then raise exception 'Invalid campaign daily limit'; end if;
  update public.marketing_campaign_worker_lease
  set budget_used = case when budget_date = v_day then budget_used + 1 else 1 end,
      budget_date = v_day
  where singleton and owner = p_owner and expires_at > clock_timestamp()
    and (budget_date is distinct from v_day or budget_used < p_daily_limit);
  if found then return query select true, null::timestamptz; return; end if;
  if not exists (select 1 from public.marketing_campaign_worker_lease
    where singleton and owner = p_owner and expires_at > clock_timestamp()) then
    raise exception 'Campaign worker lease expired';
  end if;
  return query select false, (v_day + 1)::timestamp at time zone 'UTC';
end;
$$;
revoke all on function public.reserve_campaign_provider_slot(uuid, integer) from public, anon, authenticated;
grant execute on function public.reserve_campaign_provider_slot(uuid, integer) to service_role;
