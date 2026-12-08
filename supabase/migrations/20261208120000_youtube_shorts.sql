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
  asset_key text not null,
  asset_size integer not null check (asset_size > 0),
  source_published_at timestamptz not null,
  publish_at timestamptz,
  upload_started_at timestamptz,
  title text not null,
  description text not null,
  made_for_kids boolean not null,
  contains_synthetic_media boolean not null,
  approved_at timestamptz not null default now(),
  status text not null default 'queued' check (status in ('queued','uploading','processing','scheduled','published','attention','failed')),
  session_url text,
  video_id text,
  next_check_at timestamptz not null default now(),
  checked_at timestamptz,
  confirmed_at timestamptz,
  last_error text,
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
