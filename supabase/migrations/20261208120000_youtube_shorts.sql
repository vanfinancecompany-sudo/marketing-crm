create table public.youtube_shorts_schedules (
  brand text primary key check (brand in ('vanfinance','rent2buy')),
  enabled boolean not null default false,
  start_hour integer not null default 8 check (start_hour between 6 and 21),
  end_hour integer not null default 22 check (end_hour between 7 and 23 and end_hour > start_hour),
  approved_at timestamptz,
  approved_channel_id text,
  synthetic_media boolean not null default true,
  initial_reel_ids text[] not null default '{}'
);
insert into public.youtube_shorts_schedules (brand) values ('vanfinance'), ('rent2buy');

create table public.youtube_shorts_jobs (
  id uuid primary key default gen_random_uuid(),
  channel_id text not null,
  brand text not null references public.youtube_shorts_schedules,
  reel_id text not null,
  asset_key text,
  asset_size integer check (asset_size > 0),
  source_published_at timestamptz not null,
  publish_at timestamptz,
  upload_started_at timestamptz,
  title text not null,
  description text not null,
  made_for_kids boolean not null,
  contains_synthetic_media boolean not null,
  approved_at timestamptz not null default now(),
  queue_deadline_at timestamptz not null default (now() + interval '24 hours'),
  status text not null default 'queued' check (status in ('queued','uploading','processing','scheduled','published','attention','failed')),
  session_url text,
  video_id text,
  next_check_at timestamptz not null default now(),
  checked_at timestamptz,
  confirmed_at timestamptz,
  published_at timestamptz,
  deferred_until timestamptz,
  deferred_reason text,
  last_error text,
  check (status in ('attention','failed') or (asset_key is not null and asset_size is not null)),
  unique (channel_id, asset_key),
  unique (channel_id, reel_id),
  unique (channel_id, publish_at)
);
create index youtube_shorts_due on public.youtube_shorts_jobs(next_check_at, publish_at)
  where status in ('queued','uploading','processing','scheduled');

create table public.youtube_shorts_connection (
  id boolean primary key default true check (id),
  checked_at timestamptz,
  channel_name text,
  ready boolean not null default false,
  last_error text,
  asset_evidence jsonb,
  last_scan_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  upload_hold_until timestamptz
);
insert into public.youtube_shorts_connection (id) values (true);

alter table public.youtube_shorts_schedules enable row level security;
alter table public.youtube_shorts_jobs enable row level security;
alter table public.youtube_shorts_connection enable row level security;
revoke all on public.youtube_shorts_schedules, public.youtube_shorts_jobs, public.youtube_shorts_connection from anon, authenticated;
grant select, insert, update on public.youtube_shorts_schedules, public.youtube_shorts_jobs, public.youtube_shorts_connection to service_role;

create table public.youtube_shorts_job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.youtube_shorts_jobs,
  recorded_at timestamptz not null default clock_timestamp(),
  publish_at timestamptz,
  status text not null,
  video_id text,
  reason text,
  deferred_until timestamptz
);
create index youtube_shorts_events_job_time on public.youtube_shorts_job_events(job_id, recorded_at desc, id desc);
create index youtube_shorts_jobs_public_date on public.youtube_shorts_jobs(published_at) where status = 'published';
alter table public.youtube_shorts_job_events enable row level security;
revoke all on public.youtube_shorts_job_events from public, anon, authenticated;
grant select, insert on public.youtube_shorts_job_events to service_role;

create function public.record_youtube_shorts_event() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or
     (new.status, new.publish_at, new.video_id, new.last_error, new.deferred_until, new.deferred_reason)
     is distinct from
     (old.status, old.publish_at, old.video_id, old.last_error, old.deferred_until, old.deferred_reason) then
    insert into public.youtube_shorts_job_events(job_id, publish_at, status, video_id, reason, deferred_until)
    values (
      new.id, new.publish_at,
      case when new.deferred_until is not null and new.status in ('queued','uploading') then 'deferred'
           when new.status = 'attention' then 'failed'
           else new.status end,
      new.video_id, coalesce(new.deferred_reason, new.last_error), new.deferred_until
    );
  end if;
  return new;
end;
$$;
revoke all on function public.record_youtube_shorts_event() from public, anon, authenticated;
grant execute on function public.record_youtube_shorts_event() to service_role;

create trigger youtube_shorts_report_event
after insert or update on public.youtube_shorts_jobs
for each row execute function public.record_youtube_shorts_event();

create function public.youtube_shorts_daily_report(report_day date, expected_channel text)
returns table (
  id uuid, brand text, title text, status text, video_id text,
  publish_at timestamptz, published_at timestamptz, confirmed_at timestamptz,
  reason text, deferred_until timestamptz, overdue boolean
)
language sql stable set search_path = '' as $$
  with bounds as (
    select report_day::timestamp at time zone 'Europe/London' as start_at,
           (report_day + 1)::timestamp at time zone 'Europe/London' as end_at,
           report_day = (now() at time zone 'Europe/London')::date as is_today
  ), confirmed as (
    select j.id, j.brand, j.title, j.status, j.video_id, j.publish_at, j.published_at, j.confirmed_at,
           null::text as reason, null::timestamptz as deferred_until, false as overdue
    from public.youtube_shorts_jobs j cross join bounds b
    where j.channel_id = expected_channel and j.status = 'published'
      and j.video_id ~ '^[A-Za-z0-9_-]{11}$' and j.confirmed_at is not null
      and j.published_at >= b.start_at and j.published_at < b.end_at
  ), activity as (
    select j.id, j.brand, j.title, e.status, e.video_id, e.publish_at,
           null::timestamptz as published_at, null::timestamptz as confirmed_at, e.reason, e.deferred_until,
           e.status in ('queued','uploading','scheduled','processing','deferred')
             and coalesce(
               least(e.publish_at, case when e.status in ('queued','uploading','deferred') then j.queue_deadline_at end)
                 <= least(b.end_at, now()), false
             ) as overdue
    from public.youtube_shorts_jobs j cross join bounds b
    join lateral (
      select ev.* from public.youtube_shorts_job_events ev
      where ev.job_id = j.id and ev.recorded_at < b.end_at
      order by ev.recorded_at desc, ev.id desc limit 1
    ) e on true
    where j.channel_id = expected_channel and e.status <> 'published'
      and not exists (select 1 from confirmed c where c.id = j.id)
      and (j.published_at is null or j.published_at >= b.end_at)
      and (
        e.recorded_at >= b.start_at
        or (e.publish_at >= b.start_at and e.publish_at < b.end_at)
        or (b.is_today and e.status in ('queued','uploading','scheduled','processing','deferred'))
      )
  )
  select * from confirmed
  union all
  select * from activity
  order by published_at desc nulls last, publish_at asc nulls last, id;
$$;
revoke all on function public.youtube_shorts_daily_report(date,text) from public, anon, authenticated;
grant execute on function public.youtube_shorts_daily_report(date,text) to service_role;
