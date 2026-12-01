create table if not exists public.marketing_crm_email_event_replays (
  id uuid primary key default gen_random_uuid(),
  event_key text not null references public.marketing_crm_email_event_outbox(event_key),
  prior_attempts integer not null,
  reason text not null,
  requested_at timestamptz not null default now()
);
alter table public.marketing_crm_email_event_replays enable row level security;
revoke all on public.marketing_crm_email_event_replays from public, anon, authenticated;
grant select, insert on public.marketing_crm_email_event_replays to service_role;

create or replace function public.marketing_retry_crm_email_event(p_event_key text, p_reason text)
returns boolean
language plpgsql set search_path = '' as $$
declare
  event public.marketing_crm_email_event_outbox%rowtype;
begin
  if nullif(btrim(p_reason), '') is null then
    raise exception 'A replay reason is required';
  end if;
  select * into event from public.marketing_crm_email_event_outbox
    where event_key = p_event_key and status = 'needs_review' for update;
  if not found or event.payload = '{}'::jsonb then return false; end if;
  insert into public.marketing_crm_email_event_replays (event_key, prior_attempts, reason)
    values (event.event_key, event.attempts, left(p_reason, 500));
  update public.marketing_crm_email_event_outbox
    set status = 'pending', attempts = 0, due_at = now(), claim_id = null
    where event_key = event.event_key;
  return true;
end;
$$;
revoke all on function public.marketing_retry_crm_email_event(text, text) from public, anon, authenticated;
grant execute on function public.marketing_retry_crm_email_event(text, text) to service_role;
