-- SEO Ranking Centre: storage-efficient, normalized schema for Google Search Console
-- Daily keyword, device, page, and watchlist tracking for Van Finance Company & Rent2Buy Vans.
-- Designed specifically for minimal Supabase disk footprint (~56B heap/row for daily query facts).

create table if not exists public.seo_sites (
  site_id smallint primary key check (site_id in (1, 2)),
  site_key text not null unique check (site_key in ('vanfinance', 'rent2buy')),
  label text not null,
  gsc_property text not null unique,
  property_type text not null check (property_type in ('url_prefix', 'domain')),
  canonical_origin text not null,
  country_code text not null default 'gbr',
  enabled boolean not null default true,
  backfill_target_days smallint not null default 485 check (backfill_target_days between 7 and 500),
  device_query_retention_days smallint not null default 90 check (device_query_retention_days between 14 and 500),
  query_page_retention_days smallint not null default 90 check (query_page_retention_days between 14 and 500),
  storage_budget_mb integer not null default 150 check (storage_budget_mb between 25 and 2048),
  created_at timestamptz not null default now()
);

insert into public.seo_sites (site_id, site_key, label, gsc_property, property_type, canonical_origin, country_code)
values
  (1, 'vanfinance', 'Van Finance Company', 'https://www.vanfinancecompany.co.uk/', 'url_prefix', 'https://www.vanfinancecompany.co.uk', 'gbr'),
  (2, 'rent2buy', 'Rent2Buy Vans', 'sc-domain:rent2buyvans.co.uk', 'domain', 'https://www.rent2buyvans.co.uk', 'gbr')
on conflict (site_id) do nothing;

create table if not exists public.seo_categories (
  id smallint generated always as identity primary key,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  slug text not null,
  label text not null,
  is_commercial boolean not null default true,
  sort_order smallint not null default 50,
  match_patterns text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (site_id, slug)
);

insert into public.seo_categories (site_id, slug, label, is_commercial, sort_order, match_patterns)
values
  -- Van Finance Company (site_id = 1)
  (1, 'subprime-van-finance', 'Subprime van finance', true, 10, array['subprime', 'sub prime', 'sub-prime', 'non prime', 'adverse credit']),
  (1, 'bad-credit-van-finance', 'Bad credit van finance', true, 20, array['bad credit', 'terrible credit', 'very bad credit', 'guaranteed van finance', 'no credit check van finance']),
  (1, 'poor-credit-van-finance', 'Poor credit van finance', true, 30, array['poor credit', 'low credit', 'weak credit', 'fair credit', 'credit score']),
  (1, 'ccj-and-iva', 'CCJ and IVA', true, 40, array['ccj', 'iva', 'default', 'defaults', 'bankrupt', 'bankruptcy', 'arrears', 'debt management']),
  (1, 'no-deposit', 'No deposit', true, 50, array['no deposit', 'zero deposit', '0 deposit', '£0 deposit', '99 deposit', '£99 deposit', 'low deposit']),
  (1, 'self-employed', 'Self-employed', true, 60, array['self employed', 'self-employed', 'sole trader', 'new business', 'startup', 'start up', 'ltd company', 'limited company', 'business van finance']),
  (1, 'vehicle-specific-finance', 'Vehicle-specific finance', true, 70, array['transit', 'vivaro', 'trafic', 'sprinter', 'berlingo', 'partner', 'caddy', 'transporter', 'crafter', 'custom', 'combo', 'doblo', 'ducato', 'boxer', 'relay', 'master', 'movano', 'dispatch', 'expert', 'proace', 'ranger', 'hilux', 'nv200', 'nv300', 'nv400', 'maxus', 'edeliver', 'tipper', 'luton', 'dropside', 'crew cab', 'refrigerated', 'electric van']),
  (1, 'regional-finance-searches', 'Regional finance searches', true, 80, array['near me', 'london', 'manchester', 'birmingham', 'leeds', 'liverpool', 'sheffield', 'bristol', 'glasgow', 'edinburgh', 'cardiff', 'newcastle', 'nottingham', 'leicester', 'coventry', 'bradford', 'yorkshire', 'essex', 'kent', 'surrey', 'scotland', 'wales', 'midlands', 'north west', 'north east', 'south west']),
  (1, 'used-van-finance', 'Used van finance', true, 90, array['used van', 'second hand van', 'secondhand van', 'pre owned van', 'van finance', 'commercial vehicle finance', 'finance a van']),
  (1, 'other-keywords', 'Other keywords', false, 100, array[]::text[]),
  -- Rent2Buy Vans (site_id = 2)
  (2, 'rent-to-buy-vans', 'Rent to buy vans', true, 10, array['rent to buy', 'rent2buy', 'rent 2 buy', 'rent-to-buy', 'flexibuy', 'flexi buy']),
  (2, 'rent-to-own-vans', 'Rent to own vans', true, 20, array['rent to own', 'rent2own', 'rent 2 own', 'rent-to-own', 'hire to buy', 'lease to own', 'lease to buy']),
  (2, 'no-credit-check-vans', 'No credit check vans', true, 30, array['no credit check', 'without credit check', 'no credit checks', 'guaranteed approval', 'affordability based']),
  (2, 'bad-credit-van-rental', 'Bad credit van rental', true, 40, array['bad credit', 'poor credit', 'ccj', 'iva', 'adverse credit', 'refused finance', 'declined finance']),
  (2, 'long-term-rental', 'Long-term rental', true, 50, array['long term', 'long-term', 'monthly van', 'flexible van', 'van subscription', '12 month', '24 month', '36 month', 'contract hire']),
  (2, 'self-employed', 'Self-employed', true, 60, array['self employed', 'self-employed', 'sole trader', 'courier', 'delivery driver', 'tradesman', 'business', 'new business']),
  (2, 'vehicle-specific-rental', 'Vehicle-specific rental', true, 70, array['transit', 'vivaro', 'trafic', 'sprinter', 'berlingo', 'partner', 'caddy', 'transporter', 'crafter', 'custom', 'combo', 'doblo', 'ducato', 'boxer', 'relay', 'master', 'movano', 'dispatch', 'expert', 'proace', 'maxus', 'edeliver', 'tipper', 'luton', 'dropside', 'crew cab', 'lwb', 'swb', 'mwb', 'electric van']),
  (2, 'regional-searches', 'Regional searches', true, 80, array['near me', 'london', 'manchester', 'birmingham', 'leeds', 'liverpool', 'sheffield', 'bristol', 'glasgow', 'edinburgh', 'cardiff', 'newcastle', 'nottingham', 'leicester', 'coventry', 'bradford', 'yorkshire', 'essex', 'kent', 'surrey', 'scotland', 'wales', 'midlands', 'north west', 'north east', 'south west']),
  (2, 'affordable-van-rental', 'Affordable van rental', true, 90, array['cheap van', 'affordable van', 'low cost van', 'weekly van', 'budget van', 'van rental', 'van hire']),
  (2, 'other-keywords', 'Other keywords', false, 100, array[]::text[])
on conflict (site_id, slug) do nothing;

-- Dictionary tables: store every unique query and URL exactly once per site
create table if not exists public.seo_queries (
  id integer generated always as identity primary key,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  query text not null,
  category_slug text not null default 'other-keywords',
  category_locked boolean not null default false,
  is_favourite boolean not null default false,
  is_manual_target boolean not null default false,
  first_seen_date date,
  last_seen_date date,
  notes text not null default '',
  created_at timestamptz not null default now(),
  unique (site_id, query)
);

create index if not exists seo_queries_site_fav_idx on public.seo_queries(site_id, is_favourite) where is_favourite = true;
create index if not exists seo_queries_site_cat_idx on public.seo_queries(site_id, category_slug);

create table if not exists public.seo_pages (
  id integer generated always as identity primary key,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  url text not null,
  path text not null,
  first_seen_date date,
  last_seen_date date,
  unique (site_id, url)
);

-- Sitewide daily totals per device (device: 0=all, 1=desktop, 2=mobile, 3=tablet)
-- ~4 rows/site/day -> < 0.5 MiB for 24 months across both websites
create table if not exists public.seo_daily_site_metrics (
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  report_date date not null,
  device smallint not null check (device in (0, 1, 2, 3)),
  is_finalized boolean not null default true,
  clicks integer not null default 0,
  impressions integer not null default 0,
  pos_x100 integer,
  total_keywords integer not null default 0,
  pos_1_3 integer not null default 0,
  pos_4_10 integer not null default 0,
  pos_11_20 integer not null default 0,
  pos_21_50 integer not null default 0,
  pos_51_100 integer not null default 0,
  improved_count integer not null default 0,
  declining_count integer not null default 0,
  new_count integer not null default 0,
  lost_count integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (site_id, device, report_date)
);

-- Daily property-level query metrics (ordered for minimal 8-byte Postgres alignment padding)
-- Property-level position ONLY (from GSC ['query'] or ['query','device']), never mixed with page-level position.
-- top_page_id records the primary landing page ID for display without multiplying fact rows.
create table if not exists public.seo_daily_query_metrics (
  query_id integer not null references public.seo_queries(id) on delete cascade,
  top_page_id integer references public.seo_pages(id) on delete set null,
  clicks integer not null default 0,
  impressions integer not null default 0,
  pos_x100 integer not null check (pos_x100 >= 100),
  report_date date not null,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  device smallint not null check (device in (0, 1, 2, 3)),
  is_finalized boolean not null default true,
  primary key (site_id, device, report_date, query_id)
);

-- Single lean index supporting keyword detail history charts & rolling lookbacks
create index if not exists seo_dqm_query_history_idx
  on public.seo_daily_query_metrics(site_id, query_id, device, report_date desc);

-- Daily exact page-level metrics (from GSC ['page'], never mixed with property-level query metrics)
create table if not exists public.seo_daily_page_metrics (
  page_id integer not null references public.seo_pages(id) on delete cascade,
  clicks integer not null default 0,
  impressions integer not null default 0,
  pos_x100 integer not null check (pos_x100 >= 100),
  report_date date not null,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  is_finalized boolean not null default true,
  primary key (site_id, report_date, page_id)
);

create index if not exists seo_dpm_page_history_idx
  on public.seo_daily_page_metrics(site_id, page_id, report_date desc);

-- Rolling query-page breakdown (pruned by query_page_retention_days, default 90d)
-- Powers associated ranking pages and keyword cannibalisation detection without 16-month cube bloat.
create table if not exists public.seo_daily_query_page_metrics (
  query_id integer not null references public.seo_queries(id) on delete cascade,
  page_id integer not null references public.seo_pages(id) on delete cascade,
  clicks integer not null default 0,
  impressions integer not null default 0,
  pos_x100 integer not null check (pos_x100 >= 100),
  report_date date not null,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  primary key (site_id, report_date, query_id, page_id)
);

create index if not exists seo_dqpm_query_idx
  on public.seo_daily_query_page_metrics(site_id, query_id, report_date desc);

-- Precomputed per-(site, device, query) latest snapshot for instant <20ms keyword table & opportunities
create table if not exists public.seo_query_latest_snapshot (
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  device smallint not null check (device in (0, 1, 2, 3)),
  query_id integer not null references public.seo_queries(id) on delete cascade,
  top_page_id integer references public.seo_pages(id) on delete set null,
  latest_date date,
  prev_date date,
  latest_pos_x100 integer,
  prev_pos_x100 integer,
  pos_7d_x100 integer,
  pos_28d_x100 integer,
  pos_90d_x100 integer,
  delta_1d_x100 integer,
  delta_7d_x100 integer,
  delta_28d_x100 integer,
  delta_90d_x100 integer,
  rolling_7d_pos_x100 integer,
  rolling_28d_pos_x100 integer,
  rolling_prev_28d_pos_x100 integer,
  clicks_latest integer not null default 0,
  impressions_latest integer not null default 0,
  clicks_28d integer not null default 0,
  impressions_28d integer not null default 0,
  clicks_prev_28d integer not null default 0,
  impressions_prev_28d integer not null default 0,
  movement_status text not null default 'unobserved'
    check (movement_status in ('improved', 'declining', 'unchanged', 'new', 'disappeared', 'unobserved')),
  updated_at timestamptz not null default now(),
  primary key (site_id, device, query_id)
);

create index if not exists seo_qls_impressions_idx
  on public.seo_query_latest_snapshot(site_id, device, impressions_28d desc, query_id);
create index if not exists seo_qls_movement_idx
  on public.seo_query_latest_snapshot(site_id, device, movement_status);

-- Per-site synchronisation state, lease, backfill cursor, sample storage estimate, and health telemetry
create table if not exists public.seo_sync_state (
  site_id smallint primary key references public.seo_sites(site_id) on delete cascade,
  lease_id uuid,
  lease_until timestamptz,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_manual_refresh_at timestamptz,
  latest_finalized_date date,
  latest_provisional_date date,
  last_records_imported integer not null default 0,
  last_status text not null default 'never_run'
    check (last_status in ('never_run', 'running', 'success', 'partial', 'warning', 'failed', 'auth_failed', 'rate_limited', 'paused_budget')),
  last_error text not null default '',
  last_error_kind text not null default 'none'
    check (last_error_kind in ('none', 'auth', 'permission', 'rate_limit', 'storage_budget', 'api', 'database')),
  backfill_status text not null default 'sample_pending'
    check (backfill_status in ('sample_pending', 'sample_measured', 'running', 'paused', 'paused_budget', 'complete')),
  backfill_cursor_date date,
  backfill_earliest_date date,
  backfill_days_completed integer not null default 0,
  backfill_days_total integer not null default 485,
  sample_report jsonb,
  last_storage_bytes bigint,
  updated_at timestamptz not null default now()
);

insert into public.seo_sync_state (site_id) values (1), (2)
on conflict (site_id) do nothing;

-- Compact run audit log (pruned to 90 days)
create table if not exists public.seo_sync_runs (
  id bigint generated always as identity primary key,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  run_mode text not null check (run_mode in ('daily', 'manual', 'sample', 'backfill', 'verify')),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null default 'running'
    check (status in ('running', 'success', 'partial', 'failed', 'auth_failed', 'rate_limited', 'paused_budget')),
  dates_processed integer not null default 0,
  rows_written integer not null default 0,
  storage_bytes bigint,
  error_kind text not null default 'none',
  error_message text not null default ''
);

create index if not exists seo_sync_runs_site_time_idx
  on public.seo_sync_runs(site_id, started_at desc);

-- Strict Row Level Security: zero public/anon/authenticated access; service_role only
alter table public.seo_sites enable row level security;
alter table public.seo_categories enable row level security;
alter table public.seo_queries enable row level security;
alter table public.seo_pages enable row level security;
alter table public.seo_daily_site_metrics enable row level security;
alter table public.seo_daily_query_metrics enable row level security;
alter table public.seo_daily_page_metrics enable row level security;
alter table public.seo_daily_query_page_metrics enable row level security;
alter table public.seo_query_latest_snapshot enable row level security;
alter table public.seo_sync_state enable row level security;
alter table public.seo_sync_runs enable row level security;

revoke all on
  public.seo_sites,
  public.seo_categories,
  public.seo_queries,
  public.seo_pages,
  public.seo_daily_site_metrics,
  public.seo_daily_query_metrics,
  public.seo_daily_page_metrics,
  public.seo_daily_query_page_metrics,
  public.seo_query_latest_snapshot,
  public.seo_sync_state,
  public.seo_sync_runs
from public, anon, authenticated;

grant select, insert, update, delete on
  public.seo_sites,
  public.seo_categories,
  public.seo_queries,
  public.seo_pages,
  public.seo_daily_site_metrics,
  public.seo_daily_query_metrics,
  public.seo_daily_page_metrics,
  public.seo_daily_query_page_metrics,
  public.seo_query_latest_snapshot,
  public.seo_sync_state,
  public.seo_sync_runs
to service_role;

grant usage, select on all sequences in schema public to service_role;

-- Measure actual live Postgres storage of all SEO Ranking Centre tables + whole DB
create or replace function public.seo_measure_storage_bytes()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  tbl text;
  tbl_bytes bigint;
  seo_total bigint := 0;
  breakdown jsonb := '{}'::jsonb;
  db_bytes bigint := 0;
begin
  for tbl in
    select unnest(array[
      'seo_sites',
      'seo_categories',
      'seo_queries',
      'seo_pages',
      'seo_daily_site_metrics',
      'seo_daily_query_metrics',
      'seo_daily_page_metrics',
      'seo_daily_query_page_metrics',
      'seo_query_latest_snapshot',
      'seo_sync_state',
      'seo_sync_runs'
    ])
  loop
    select coalesce(pg_catalog.pg_total_relation_size(pg_catalog.to_regclass('public.' || tbl)), 0)
      into tbl_bytes;
    seo_total := seo_total + tbl_bytes;
    breakdown := breakdown || jsonb_build_object(tbl, tbl_bytes);
  end loop;

  select pg_catalog.pg_database_size(pg_catalog.current_database()) into db_bytes;

  return jsonb_build_object(
    'seo_total_bytes', seo_total,
    'seo_total_mb', round((seo_total::numeric / 1048576.0), 2),
    'database_total_bytes', db_bytes,
    'database_total_gib', round((db_bytes::numeric / 1073741824.0), 3),
    'tables', breakdown,
    'measured_at', now()
  );
end;
$$;

revoke all on function public.seo_measure_storage_bytes() from public, anon, authenticated;
grant execute on function public.seo_measure_storage_bytes() to service_role;

-- Retention pruning for high-volume sub-breakdowns (preserves all-device daily history)
create or replace function public.seo_prune_retention(
  p_site_id smallint,
  p_device_days integer default 90,
  p_query_page_days integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  del_device integer := 0;
  del_qp integer := 0;
  del_runs integer := 0;
begin
  delete from public.seo_daily_query_metrics
   where site_id = p_site_id
     and device in (1, 2, 3)
     and report_date < (current_date - greatest(14, p_device_days));
  get diagnostics del_device = row_count;

  delete from public.seo_daily_query_page_metrics
   where site_id = p_site_id
     and report_date < (current_date - greatest(14, p_query_page_days));
  get diagnostics del_qp = row_count;

  delete from public.seo_sync_runs
   where site_id = p_site_id
     and started_at < (now() - interval '90 days');
  get diagnostics del_runs = row_count;

  return jsonb_build_object(
    'deleted_device_query_rows', del_device,
    'deleted_query_page_rows', del_qp,
    'deleted_sync_runs', del_runs
  );
end;
$$;

revoke all on function public.seo_prune_retention(smallint, integer, integer) from public, anon, authenticated;
grant execute on function public.seo_prune_retention(smallint, integer, integer) to service_role;

-- Set-based snapshot refresh: exact impression-weighted rolling averages, strict NULL handling
-- Never treats missing observations as position 0, position 100, or a fake decline.
create or replace function public.seo_refresh_query_snapshots(
  p_site_id smallint,
  p_device smallint,
  p_as_of_date date
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected integer := 0;
  d_prev date := p_as_of_date - 1;
  d_7 date := p_as_of_date - 7;
  d_28 date := p_as_of_date - 28;
  d_90 date := p_as_of_date - 90;
begin
  with all_queries as (
    select id as query_id, first_seen_date, last_seen_date, is_manual_target
      from public.seo_queries
     where site_id = p_site_id
  ),
  latest_obs as (
    select distinct on (query_id)
      query_id,
      report_date as latest_date,
      pos_x100 as latest_pos_x100,
      clicks as clicks_latest,
      impressions as impressions_latest,
      top_page_id
    from public.seo_daily_query_metrics
    where site_id = p_site_id
      and device = p_device
      and report_date <= p_as_of_date
      and report_date >= p_as_of_date - 14
    order by query_id, report_date desc
  ),
  prev_obs as (
    select distinct on (m.query_id)
      m.query_id,
      m.report_date as prev_date,
      m.pos_x100 as prev_pos_x100
    from public.seo_daily_query_metrics m
    join latest_obs l on l.query_id = m.query_id
    where m.site_id = p_site_id
      and m.device = p_device
      and m.report_date < l.latest_date
      and m.report_date >= l.latest_date - 7
    order by m.query_id, m.report_date desc
  ),
  ref_7d as (
    select distinct on (query_id) query_id, pos_x100 as pos_7d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device
      and report_date between d_7 - 3 and d_7 + 1
    order by query_id, abs(report_date - d_7) asc, report_date desc
  ),
  ref_28d as (
    select distinct on (query_id) query_id, pos_x100 as pos_28d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device
      and report_date between d_28 - 4 and d_28 + 2
    order by query_id, abs(report_date - d_28) asc, report_date desc
  ),
  ref_90d as (
    select distinct on (query_id) query_id, pos_x100 as pos_90d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device
      and report_date between d_90 - 7 and d_90 + 3
    order by query_id, abs(report_date - d_90) asc, report_date desc
  ),
  rolling as (
    select
      query_id,
      sum(case when report_date > p_as_of_date - 7 then impressions else 0 end) as imp_7d,
      sum(case when report_date > p_as_of_date - 7 then pos_x100::bigint * impressions else 0 end) as wpos_7d,
      sum(case when report_date > p_as_of_date - 28 then clicks else 0 end)::integer as clicks_28d,
      sum(case when report_date > p_as_of_date - 28 then impressions else 0 end)::integer as impressions_28d,
      sum(case when report_date > p_as_of_date - 28 then pos_x100::bigint * impressions else 0 end) as wpos_28d,
      sum(case when report_date <= p_as_of_date - 28 and report_date > p_as_of_date - 56 then clicks else 0 end)::integer as clicks_prev_28d,
      sum(case when report_date <= p_as_of_date - 28 and report_date > p_as_of_date - 56 then impressions else 0 end)::integer as impressions_prev_28d,
      sum(case when report_date <= p_as_of_date - 28 and report_date > p_as_of_date - 56 then pos_x100::bigint * impressions else 0 end) as wpos_prev_28d
    from public.seo_daily_query_metrics
    where site_id = p_site_id
      and device = p_device
      and report_date > p_as_of_date - 56
      and report_date <= p_as_of_date
    group by query_id
  ),
  computed as (
    select
      p_site_id as site_id,
      p_device as device,
      q.query_id,
      l.top_page_id,
      l.latest_date,
      p.prev_date,
      l.latest_pos_x100,
      p.prev_pos_x100,
      r7.pos_7d_x100,
      r28.pos_28d_x100,
      r90.pos_90d_x100,
      -- Positive delta means improved ranking (position number dropped, e.g. 12.0 -> 8.0 = +4.00)
      case when l.latest_pos_x100 is not null and p.prev_pos_x100 is not null
           then p.prev_pos_x100 - l.latest_pos_x100 else null end as delta_1d_x100,
      case when l.latest_pos_x100 is not null and r7.pos_7d_x100 is not null
           then r7.pos_7d_x100 - l.latest_pos_x100 else null end as delta_7d_x100,
      case when l.latest_pos_x100 is not null and r28.pos_28d_x100 is not null
           then r28.pos_28d_x100 - l.latest_pos_x100 else null end as delta_28d_x100,
      case when l.latest_pos_x100 is not null and r90.pos_90d_x100 is not null
           then r90.pos_90d_x100 - l.latest_pos_x100 else null end as delta_90d_x100,
      case when coalesce(rol.imp_7d, 0) > 0 then round(rol.wpos_7d::numeric / rol.imp_7d)::integer else null end as rolling_7d_pos_x100,
      case when coalesce(rol.impressions_28d, 0) > 0 then round(rol.wpos_28d::numeric / rol.impressions_28d)::integer else null end as rolling_28d_pos_x100,
      case when coalesce(rol.impressions_prev_28d, 0) > 0 then round(rol.wpos_prev_28d::numeric / rol.impressions_prev_28d)::integer else null end as rolling_prev_28d_pos_x100,
      coalesce(l.clicks_latest, 0) as clicks_latest,
      coalesce(l.impressions_latest, 0) as impressions_latest,
      coalesce(rol.clicks_28d, 0) as clicks_28d,
      coalesce(rol.impressions_28d, 0) as impressions_28d,
      coalesce(rol.clicks_prev_28d, 0) as clicks_prev_28d,
      coalesce(rol.impressions_prev_28d, 0) as impressions_prev_28d,
      case
        when l.latest_pos_x100 is null and coalesce(rol.impressions_prev_28d, 0) > 0 then 'disappeared'
        when l.latest_pos_x100 is null then 'unobserved'
        when q.first_seen_date is not null and q.first_seen_date >= p_as_of_date - 7 and p.prev_pos_x100 is null then 'new'
        when p.prev_pos_x100 is not null and (p.prev_pos_x100 - l.latest_pos_x100) >= 30 then 'improved'
        when p.prev_pos_x100 is not null and (p.prev_pos_x100 - l.latest_pos_x100) <= -30 then 'declining'
        else 'unchanged'
      end as movement_status
    from all_queries q
    left join latest_obs l on l.query_id = q.query_id
    left join prev_obs p on p.query_id = q.query_id
    left join ref_7d r7 on r7.query_id = q.query_id
    left join ref_28d r28 on r28.query_id = q.query_id
    left join ref_90d r90 on r90.query_id = q.query_id
    left join rolling rol on rol.query_id = q.query_id
    where l.query_id is not null
       or rol.query_id is not null
       or q.is_manual_target = true
  )
  insert into public.seo_query_latest_snapshot (
    site_id, device, query_id, top_page_id, latest_date, prev_date,
    latest_pos_x100, prev_pos_x100, pos_7d_x100, pos_28d_x100, pos_90d_x100,
    delta_1d_x100, delta_7d_x100, delta_28d_x100, delta_90d_x100,
    rolling_7d_pos_x100, rolling_28d_pos_x100, rolling_prev_28d_pos_x100,
    clicks_latest, impressions_latest, clicks_28d, impressions_28d,
    clicks_prev_28d, impressions_prev_28d, movement_status, updated_at
  )
  select
    site_id, device, query_id, top_page_id, latest_date, prev_date,
    latest_pos_x100, prev_pos_x100, pos_7d_x100, pos_28d_x100, pos_90d_x100,
    delta_1d_x100, delta_7d_x100, delta_28d_x100, delta_90d_x100,
    rolling_7d_pos_x100, rolling_28d_pos_x100, rolling_prev_28d_pos_x100,
    clicks_latest, impressions_latest, clicks_28d, impressions_28d,
    clicks_prev_28d, impressions_prev_28d, movement_status, now()
  from computed
  on conflict (site_id, device, query_id) do update set
    top_page_id = excluded.top_page_id,
    latest_date = excluded.latest_date,
    prev_date = excluded.prev_date,
    latest_pos_x100 = excluded.latest_pos_x100,
    prev_pos_x100 = excluded.prev_pos_x100,
    pos_7d_x100 = excluded.pos_7d_x100,
    pos_28d_x100 = excluded.pos_28d_x100,
    pos_90d_x100 = excluded.pos_90d_x100,
    delta_1d_x100 = excluded.delta_1d_x100,
    delta_7d_x100 = excluded.delta_7d_x100,
    delta_28d_x100 = excluded.delta_28d_x100,
    delta_90d_x100 = excluded.delta_90d_x100,
    rolling_7d_pos_x100 = excluded.rolling_7d_pos_x100,
    rolling_28d_pos_x100 = excluded.rolling_28d_pos_x100,
    rolling_prev_28d_pos_x100 = excluded.rolling_prev_28d_pos_x100,
    clicks_latest = excluded.clicks_latest,
    impressions_latest = excluded.impressions_latest,
    clicks_28d = excluded.clicks_28d,
    impressions_28d = excluded.impressions_28d,
    clicks_prev_28d = excluded.clicks_prev_28d,
    impressions_prev_28d = excluded.impressions_prev_28d,
    movement_status = excluded.movement_status,
    updated_at = now();

  get diagnostics affected = row_count;

  -- Update latest site summary bucket counts on seo_daily_site_metrics
  update public.seo_daily_site_metrics s
     set total_keywords = agg.total_kw,
         pos_1_3 = agg.p1_3,
         pos_4_10 = agg.p4_10,
         pos_11_20 = agg.p11_20,
         pos_21_50 = agg.p21_50,
         pos_51_100 = agg.p51_100,
         improved_count = agg.improved_cnt,
         declining_count = agg.declining_cnt,
         new_count = agg.new_cnt,
         lost_count = agg.lost_cnt,
         updated_at = now()
    from (
      select
        count(*) filter (where latest_pos_x100 is not null)::integer as total_kw,
        count(*) filter (where latest_pos_x100 between 100 and 350)::integer as p1_3,
        count(*) filter (where latest_pos_x100 > 350 and latest_pos_x100 <= 1050)::integer as p4_10,
        count(*) filter (where latest_pos_x100 > 1050 and latest_pos_x100 <= 2050)::integer as p11_20,
        count(*) filter (where latest_pos_x100 > 2050 and latest_pos_x100 <= 5050)::integer as p21_50,
        count(*) filter (where latest_pos_x100 > 5050 and latest_pos_x100 <= 10050)::integer as p51_100,
        count(*) filter (where movement_status = 'improved')::integer as improved_cnt,
        count(*) filter (where movement_status = 'declining')::integer as declining_cnt,
        count(*) filter (where movement_status = 'new')::integer as new_cnt,
        count(*) filter (where movement_status = 'disappeared')::integer as lost_cnt
      from public.seo_query_latest_snapshot
      where site_id = p_site_id and device = p_device
    ) agg
   where s.site_id = p_site_id
     and s.device = p_device
     and s.report_date = p_as_of_date;

  return affected;
end;
$$;

revoke all on function public.seo_refresh_query_snapshots(smallint, smallint, date) from public, anon, authenticated;
grant execute on function public.seo_refresh_query_snapshots(smallint, smallint, date) to service_role;
