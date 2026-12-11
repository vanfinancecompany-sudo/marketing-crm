-- SEO Ranking Centre: storage-efficient, normalized schema for Google Search Console
-- Daily keyword, device, page, and watchlist tracking for Van Finance Company & Rent2Buy Vans.
-- Includes atomic per-date dataset reconciliation, strict consecutive daily vs stale tracking,
-- finalised-only dashboards, server-side backfill approval state, and zero-truncation SQL RPCs.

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
  max_db_gib numeric(6,2) not null default 7.90 check (max_db_gib between 1.00 and 500.00),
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

-- Daily property-level query metrics (aligned for minimal Postgres tuple padding)
-- Property-level position ONLY (never mixed with page-level position).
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

create index if not exists seo_dqm_query_history_idx
  on public.seo_daily_query_metrics(site_id, query_id, device, report_date desc);

-- Daily exact page-level metrics (never mixed with property-level query metrics)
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
create table if not exists public.seo_daily_query_page_metrics (
  query_id integer not null references public.seo_queries(id) on delete cascade,
  page_id integer not null references public.seo_pages(id) on delete cascade,
  clicks integer not null default 0,
  impressions integer not null default 0,
  pos_x100 integer not null check (pos_x100 >= 100),
  report_date date not null,
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  is_finalized boolean not null default true,
  primary key (site_id, report_date, query_id, page_id)
);

create index if not exists seo_dqpm_query_idx
  on public.seo_daily_query_page_metrics(site_id, query_id, report_date desc);

-- Temporary staging tables for atomic per-date dataset replacement (zero permanent row bloat)
create table if not exists public.seo_stage_daily_site_metrics (
  run_id uuid not null,
  site_id smallint not null,
  report_date date not null,
  device smallint not null,
  is_finalized boolean not null,
  clicks integer not null,
  impressions integer not null,
  pos_x100 integer,
  total_keywords integer not null default 0,
  primary key (run_id, site_id, device, report_date)
);

create table if not exists public.seo_stage_daily_query_metrics (
  run_id uuid not null,
  site_id smallint not null,
  report_date date not null,
  device smallint not null,
  query_id integer not null,
  top_page_id integer,
  clicks integer not null,
  impressions integer not null,
  pos_x100 integer not null,
  is_finalized boolean not null,
  primary key (run_id, site_id, device, report_date, query_id)
);

create table if not exists public.seo_stage_daily_page_metrics (
  run_id uuid not null,
  site_id smallint not null,
  report_date date not null,
  page_id integer not null,
  clicks integer not null,
  impressions integer not null,
  pos_x100 integer not null,
  is_finalized boolean not null,
  primary key (run_id, site_id, report_date, page_id)
);

create table if not exists public.seo_stage_daily_query_page_metrics (
  run_id uuid not null,
  site_id smallint not null,
  report_date date not null,
  query_id integer not null,
  page_id integer not null,
  clicks integer not null,
  impressions integer not null,
  pos_x100 integer not null,
  is_finalized boolean not null,
  primary key (run_id, site_id, report_date, query_id, page_id)
);

-- Precomputed per-(site, device, query) finalised snapshot.
-- Strictly separates consecutive daily movement (delta_1d_x100) from non-consecutive
-- last-observed movement (last_observed_delta_x100 + last_observed_gap_days) and stale flags.
create table if not exists public.seo_query_latest_snapshot (
  site_id smallint not null references public.seo_sites(site_id) on delete cascade,
  device smallint not null check (device in (0, 1, 2, 3)),
  query_id integer not null references public.seo_queries(id) on delete cascade,
  top_page_id integer references public.seo_pages(id) on delete set null,
  as_of_date date,
  latest_date date,
  is_stale boolean not null default false,
  days_since_observed smallint,
  prev_date date,
  latest_pos_x100 integer,
  prev_pos_x100 integer,
  prev_observed_date date,
  prev_observed_pos_x100 integer,
  last_observed_delta_x100 integer,
  last_observed_gap_days smallint,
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
    check (movement_status in ('improved', 'declining', 'unchanged', 'new', 'stale', 'disappeared', 'unobserved')),
  updated_at timestamptz not null default now(),
  primary key (site_id, device, query_id)
);

create index if not exists seo_qls_impressions_idx
  on public.seo_query_latest_snapshot(site_id, device, impressions_28d desc, query_id);
create index if not exists seo_qls_movement_idx
  on public.seo_query_latest_snapshot(site_id, device, movement_status);

-- Per-site synchronisation state, lease, backfill approval & cursor, storage growth telemetry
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
    check (last_status in ('never_run', 'running', 'success', 'partial', 'incomplete', 'warning', 'failed', 'auth_failed', 'rate_limited', 'paused_budget')),
  last_error text not null default '',
  last_error_kind text not null default 'none'
    check (last_error_kind in ('none', 'auth', 'permission', 'rate_limit', 'storage_budget', 'truncated', 'api', 'database')),
  property_verified_at timestamptz,
  sample_measured_at timestamptz,
  sample_verified_ok boolean not null default false,
  backfill_approved_at timestamptz,
  backfill_approved_by text not null default '',
  backfill_approved_budget_mb integer,
  backfill_status text not null default 'sample_pending'
    check (backfill_status in ('sample_pending', 'sample_measured', 'running', 'paused', 'paused_budget', 'complete')),
  backfill_cursor_date date,
  backfill_earliest_date date,
  backfill_days_completed integer not null default 0,
  backfill_days_total integer not null default 485,
  sample_report jsonb,
  last_storage_bytes bigint,
  last_db_total_bytes bigint,
  daily_growth_bytes bigint,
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
    check (status in ('running', 'success', 'partial', 'incomplete', 'failed', 'auth_failed', 'rate_limited', 'paused_budget')),
  dates_processed integer not null default 0,
  rows_written integer not null default 0,
  storage_bytes bigint,
  db_total_bytes bigint,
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
alter table public.seo_stage_daily_site_metrics enable row level security;
alter table public.seo_stage_daily_query_metrics enable row level security;
alter table public.seo_stage_daily_page_metrics enable row level security;
alter table public.seo_stage_daily_query_page_metrics enable row level security;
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
  public.seo_stage_daily_site_metrics,
  public.seo_stage_daily_query_metrics,
  public.seo_stage_daily_page_metrics,
  public.seo_stage_daily_query_page_metrics,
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
  public.seo_stage_daily_site_metrics,
  public.seo_stage_daily_query_metrics,
  public.seo_stage_daily_page_metrics,
  public.seo_stage_daily_query_page_metrics,
  public.seo_query_latest_snapshot,
  public.seo_sync_state,
  public.seo_sync_runs
to service_role;

grant usage, select on all sequences in schema public to service_role;

-- Atomic per-date reconciliation: replaces a date's dataset inside a single transaction
-- ONLY after all GSC pages were fetched cleanly. Eliminates obsolete provisional rows.
create or replace function public.seo_commit_staged_date(
  p_run_id uuid,
  p_site_id smallint,
  p_report_date date,
  p_is_finalized boolean,
  p_replace_devices boolean default true,
  p_replace_query_pages boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  already_final boolean := false;
  del_queries integer := 0;
  ins_queries integer := 0;
  del_pages integer := 0;
  ins_pages integer := 0;
  del_qp integer := 0;
  ins_qp integer := 0;
  ins_site integer := 0;
begin
  -- Never allow a provisional pull to overwrite an already-finalised date
  select exists(
    select 1 from public.seo_daily_site_metrics
     where site_id = p_site_id and report_date = p_report_date and is_finalized = true
  ) into already_final;

  if already_final and not p_is_finalized then
    delete from public.seo_stage_daily_site_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_query_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_page_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_query_page_metrics where run_id = p_run_id;
    return jsonb_build_object('skipped_downgrade', true, 'rows_written', 0);
  end if;

  -- 1. Sitewide daily totals (atomic replace for this date)
  delete from public.seo_daily_site_metrics
   where site_id = p_site_id and report_date = p_report_date;

  insert into public.seo_daily_site_metrics (
    site_id, report_date, device, is_finalized, clicks, impressions, pos_x100, total_keywords, updated_at
  )
  select site_id, report_date, device, is_finalized, clicks, impressions, pos_x100, total_keywords, now()
    from public.seo_stage_daily_site_metrics
   where run_id = p_run_id and site_id = p_site_id and report_date = p_report_date;
  get diagnostics ins_site = row_count;

  -- 2. Property-level query metrics (replace device=0, and devices 1..3 when p_replace_devices is true)
  if p_replace_devices then
    delete from public.seo_daily_query_metrics
     where site_id = p_site_id and report_date = p_report_date;
  else
    delete from public.seo_daily_query_metrics
     where site_id = p_site_id and report_date = p_report_date and device = 0;
  end if;
  get diagnostics del_queries = row_count;

  insert into public.seo_daily_query_metrics (
    query_id, top_page_id, clicks, impressions, pos_x100, report_date, site_id, device, is_finalized
  )
  select query_id, top_page_id, clicks, impressions, pos_x100, report_date, site_id, device, is_finalized
    from public.seo_stage_daily_query_metrics
   where run_id = p_run_id and site_id = p_site_id and report_date = p_report_date;
  get diagnostics ins_queries = row_count;

  -- 3. Exact page-level metrics
  delete from public.seo_daily_page_metrics
   where site_id = p_site_id and report_date = p_report_date;
  get diagnostics del_pages = row_count;

  insert into public.seo_daily_page_metrics (
    page_id, clicks, impressions, pos_x100, report_date, site_id, is_finalized
  )
  select page_id, clicks, impressions, pos_x100, report_date, site_id, is_finalized
    from public.seo_stage_daily_page_metrics
   where run_id = p_run_id and site_id = p_site_id and report_date = p_report_date;
  get diagnostics ins_pages = row_count;

  -- 4. Rolling query-page metrics (only when within retention window)
  if p_replace_query_pages then
    delete from public.seo_daily_query_page_metrics
     where site_id = p_site_id and report_date = p_report_date;
    get diagnostics del_qp = row_count;

    insert into public.seo_daily_query_page_metrics (
      query_id, page_id, clicks, impressions, pos_x100, report_date, site_id, is_finalized
    )
    select query_id, page_id, clicks, impressions, pos_x100, report_date, site_id, is_finalized
      from public.seo_stage_daily_query_page_metrics
     where run_id = p_run_id and site_id = p_site_id and report_date = p_report_date;
    get diagnostics ins_qp = row_count;
  end if;

  -- 5. Clean up staging rows for this run_id
  delete from public.seo_stage_daily_site_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_query_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_page_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_query_page_metrics where run_id = p_run_id;

  return jsonb_build_object(
    'skipped_downgrade', false,
    'deleted_queries', del_queries,
    'inserted_queries', ins_queries,
    'deleted_pages', del_pages,
    'inserted_pages', ins_pages,
    'deleted_query_pages', del_qp,
    'inserted_query_pages', ins_qp,
    'rows_written', ins_site + ins_queries + ins_pages + ins_qp
  );
end;
$$;

revoke all on function public.seo_commit_staged_date(uuid, smallint, date, boolean, boolean, boolean) from public, anon, authenticated;
grant execute on function public.seo_commit_staged_date(uuid, smallint, date, boolean, boolean, boolean) to service_role;

create or replace function public.seo_clear_staged_run(p_run_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.seo_stage_daily_site_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_query_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_page_metrics where run_id = p_run_id;
  delete from public.seo_stage_daily_query_page_metrics where run_id = p_run_id;
end;
$$;

revoke all on function public.seo_clear_staged_run(uuid) from public, anon, authenticated;
grant execute on function public.seo_clear_staged_run(uuid) to service_role;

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
      'seo_stage_daily_site_metrics',
      'seo_stage_daily_query_metrics',
      'seo_stage_daily_page_metrics',
      'seo_stage_daily_query_page_metrics',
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

-- Set-based finalised snapshot refresh:
-- 1. Strictly excludes unfinalised/provisional rows (is_finalized = true only).
-- 2. delta_1d_x100 is ONLY populated for consecutive reporting dates (p_as_of_date vs p_as_of_date - 1).
-- 3. Non-consecutive comparisons are clearly separated into last_observed_delta_x100 + last_observed_gap_days.
-- 4. Rankings with latest_date < p_as_of_date are explicitly marked is_stale = true + days_since_observed.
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
  -- Remove snapshots for queries that no longer have any finalised data and are not manual targets
  delete from public.seo_query_latest_snapshot s
   where s.site_id = p_site_id
     and s.device = p_device;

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
      and is_finalized = true
      and report_date <= p_as_of_date
      and report_date >= p_as_of_date - 14
    order by query_id, report_date desc
  ),
  -- Strictly consecutive prior reporting day (p_as_of_date - 1) for true daily movement
  prev_consecutive as (
    select
      query_id,
      report_date as prev_date,
      pos_x100 as prev_pos_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id
      and device = p_device
      and is_finalized = true
      and report_date = d_prev
  ),
  -- Most recent prior finalised observation before latest_date (clearly tagged with gap_days)
  prev_observed as (
    select distinct on (m.query_id)
      m.query_id,
      m.report_date as prev_observed_date,
      m.pos_x100 as prev_observed_pos_x100,
      (l.latest_date - m.report_date)::smallint as gap_days
    from public.seo_daily_query_metrics m
    join latest_obs l on l.query_id = m.query_id
    where m.site_id = p_site_id
      and m.device = p_device
      and m.is_finalized = true
      and m.report_date < l.latest_date
      and m.report_date >= l.latest_date - 28
    order by m.query_id, m.report_date desc
  ),
  ref_7d as (
    select distinct on (query_id) query_id, pos_x100 as pos_7d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device and is_finalized = true
      and report_date between d_7 - 3 and d_7 + 1
    order by query_id, abs(report_date - d_7) asc, report_date desc
  ),
  ref_28d as (
    select distinct on (query_id) query_id, pos_x100 as pos_28d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device and is_finalized = true
      and report_date between d_28 - 4 and d_28 + 2
    order by query_id, abs(report_date - d_28) asc, report_date desc
  ),
  ref_90d as (
    select distinct on (query_id) query_id, pos_x100 as pos_90d_x100
    from public.seo_daily_query_metrics
    where site_id = p_site_id and device = p_device and is_finalized = true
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
      and is_finalized = true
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
      p_as_of_date as as_of_date,
      l.latest_date,
      (l.latest_date is not null and l.latest_date < p_as_of_date) as is_stale,
      case when l.latest_date is not null then (p_as_of_date - l.latest_date)::smallint else null end as days_since_observed,
      case when l.latest_date = p_as_of_date then pc.prev_date else null end as prev_date,
      l.latest_pos_x100,
      case when l.latest_date = p_as_of_date then pc.prev_pos_x100 else null end as prev_pos_x100,
      po.prev_observed_date,
      po.prev_observed_pos_x100,
      case when l.latest_pos_x100 is not null and po.prev_observed_pos_x100 is not null
           then po.prev_observed_pos_x100 - l.latest_pos_x100 else null end as last_observed_delta_x100,
      po.gap_days as last_observed_gap_days,
      r7.pos_7d_x100,
      r28.pos_28d_x100,
      r90.pos_90d_x100,
      -- Consecutive daily movement ONLY when observed on BOTH p_as_of_date and p_as_of_date - 1
      case when l.latest_date = p_as_of_date and l.latest_pos_x100 is not null and pc.prev_pos_x100 is not null
           then pc.prev_pos_x100 - l.latest_pos_x100 else null end as delta_1d_x100,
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
        when l.latest_date < p_as_of_date then 'stale'
        when q.first_seen_date is not null and q.first_seen_date >= p_as_of_date - 7 and po.prev_observed_pos_x100 is null then 'new'
        when pc.prev_pos_x100 is not null and (pc.prev_pos_x100 - l.latest_pos_x100) >= 30 then 'improved'
        when pc.prev_pos_x100 is not null and (pc.prev_pos_x100 - l.latest_pos_x100) <= -30 then 'declining'
        else 'unchanged'
      end as movement_status
    from all_queries q
    left join latest_obs l on l.query_id = q.query_id
    left join prev_consecutive pc on pc.query_id = q.query_id
    left join prev_observed po on po.query_id = q.query_id
    left join ref_7d r7 on r7.query_id = q.query_id
    left join ref_28d r28 on r28.query_id = q.query_id
    left join ref_90d r90 on r90.query_id = q.query_id
    left join rolling rol on rol.query_id = q.query_id
    where l.query_id is not null
       or rol.query_id is not null
       or q.is_manual_target = true
  )
  insert into public.seo_query_latest_snapshot (
    site_id, device, query_id, top_page_id, as_of_date, latest_date, is_stale, days_since_observed,
    prev_date, latest_pos_x100, prev_pos_x100, prev_observed_date, prev_observed_pos_x100,
    last_observed_delta_x100, last_observed_gap_days,
    pos_7d_x100, pos_28d_x100, pos_90d_x100,
    delta_1d_x100, delta_7d_x100, delta_28d_x100, delta_90d_x100,
    rolling_7d_pos_x100, rolling_28d_pos_x100, rolling_prev_28d_pos_x100,
    clicks_latest, impressions_latest, clicks_28d, impressions_28d,
    clicks_prev_28d, impressions_prev_28d, movement_status, updated_at
  )
  select
    site_id, device, query_id, top_page_id, as_of_date, latest_date, is_stale, days_since_observed,
    prev_date, latest_pos_x100, prev_pos_x100, prev_observed_date, prev_observed_pos_x100,
    last_observed_delta_x100, last_observed_gap_days,
    pos_7d_x100, pos_28d_x100, pos_90d_x100,
    delta_1d_x100, delta_7d_x100, delta_28d_x100, delta_90d_x100,
    rolling_7d_pos_x100, rolling_28d_pos_x100, rolling_prev_28d_pos_x100,
    clicks_latest, impressions_latest, clicks_28d, impressions_28d,
    clicks_prev_28d, impressions_prev_28d, movement_status, now()
  from computed;

  get diagnostics affected = row_count;

  -- Update finalised site summary bucket counts on seo_daily_site_metrics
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
     and s.report_date = p_as_of_date
     and s.is_finalized = true;

  return affected;
end;
$$;

revoke all on function public.seo_refresh_query_snapshots(smallint, smallint, date) from public, anon, authenticated;
grant execute on function public.seo_refresh_query_snapshots(smallint, smallint, date) to service_role;

-- Zero-truncation SQL overview aggregation (strictly finalised metrics; provisional separated)
create or replace function public.seo_get_overview_aggregates(
  p_site_id smallint,
  p_device smallint default 0,
  p_days integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_anchor date;
  v_start date;
  v_headline jsonb;
  v_series jsonb;
  v_provisional jsonb;
  v_categories jsonb;
  v_favourites jsonb;
begin
  select max(report_date) into v_anchor
    from public.seo_daily_site_metrics
   where site_id = p_site_id and device = p_device and is_finalized = true;

  v_anchor := coalesce(v_anchor, current_date);
  v_start := v_anchor - greatest(6, least(485, p_days) - 1);

  -- Finalised headline counts across the ENTIRE snapshot table (zero row cap)
  with snap as (
    select * from public.seo_query_latest_snapshot
     where site_id = p_site_id and device = p_device
  ),
  site28 as (
    select
      coalesce(sum(clicks), 0)::bigint as clicks_28d,
      coalesce(sum(impressions), 0)::bigint as impressions_28d,
      case when coalesce(sum(impressions), 0) > 0
           then round((sum(coalesce(pos_x100, 0)::numeric * impressions) / sum(impressions)) / 100.0, 2)
           else null end as weighted_pos
    from public.seo_daily_site_metrics
    where site_id = p_site_id
      and device = p_device
      and is_finalized = true
      and report_date > v_anchor - 28
      and report_date <= v_anchor
  )
  select jsonb_build_object(
    'total_observed_keywords', count(*) filter (where latest_pos_x100 is not null),
    'stale_keywords', count(*) filter (where is_stale = true),
    'pos_1_3', count(*) filter (where latest_pos_x100 between 100 and 350),
    'pos_4_10', count(*) filter (where latest_pos_x100 > 350 and latest_pos_x100 <= 1050),
    'pos_11_20', count(*) filter (where latest_pos_x100 > 1050 and latest_pos_x100 <= 2050),
    'pos_21_50', count(*) filter (where latest_pos_x100 > 2050 and latest_pos_x100 <= 5050),
    'pos_51_100', count(*) filter (where latest_pos_x100 > 5050 and latest_pos_x100 <= 10050),
    'pos_100_plus', count(*) filter (where latest_pos_x100 > 10050),
    'improved_keywords', count(*) filter (where movement_status = 'improved'),
    'declining_keywords', count(*) filter (where movement_status = 'declining'),
    'newly_discovered_keywords', count(*) filter (where movement_status = 'new'),
    'disappeared_keywords', count(*) filter (where movement_status = 'disappeared'),
    'total_impressions_28d', (select impressions_28d from site28),
    'total_clicks_28d', (select clicks_28d from site28),
    'overall_avg_position', (select weighted_pos from site28),
    'overall_ctr', case when (select impressions_28d from site28) > 0
                        then round(((select clicks_28d from site28)::numeric / (select impressions_28d from site28)), 4)
                        else 0 end
  ) into v_headline from snap;

  -- Finalised daily chart series ONLY (unfinalised provisional rows excluded from finalised dashboard)
  select coalesce(jsonb_agg(jsonb_build_object(
    'date', report_date,
    'is_finalized', true,
    'clicks', clicks,
    'impressions', impressions,
    'ctr', case when impressions > 0 then round(clicks::numeric / impressions, 4) else 0 end,
    'position', case when pos_x100 is not null then round(pos_x100::numeric / 100.0, 2) else null end,
    'total_keywords', total_keywords,
    'pos_1_3', pos_1_3,
    'pos_4_10', pos_4_10,
    'pos_11_20', pos_11_20,
    'pos_21_50', pos_21_50,
    'pos_51_100', pos_51_100
  ) order by report_date asc), '[]'::jsonb)
  into v_series
  from public.seo_daily_site_metrics
  where site_id = p_site_id
    and device = p_device
    and is_finalized = true
    and report_date >= v_start
    and report_date <= v_anchor;

  -- Latest provisional day kept strictly separate for explicit UI badging
  select jsonb_build_object(
    'date', report_date,
    'is_finalized', false,
    'clicks', clicks,
    'impressions', impressions,
    'ctr', case when impressions > 0 then round(clicks::numeric / impressions, 4) else 0 end,
    'position', case when pos_x100 is not null then round(pos_x100::numeric / 100.0, 2) else null end,
    'total_keywords', total_keywords
  )
  into v_provisional
  from public.seo_daily_site_metrics
  where site_id = p_site_id
    and device = p_device
    and is_finalized = false
    and report_date > v_anchor
  order by report_date desc
  limit 1;

  -- Exact per-category commercial rollups across ALL keywords
  select coalesce(jsonb_agg(jsonb_build_object(
    'slug', c.slug,
    'label', c.label,
    'is_commercial', c.is_commercial,
    'keyword_count', coalesce(a.kw_count, 0),
    'top_10_count', coalesce(a.top_10, 0),
    'improved', coalesce(a.improved, 0),
    'declining', coalesce(a.declining, 0),
    'clicks_28d', coalesce(a.clicks_28d, 0),
    'impressions_28d', coalesce(a.impressions_28d, 0),
    'avg_position', a.avg_pos,
    'ctr', case when coalesce(a.impressions_28d, 0) > 0 then round(a.clicks_28d::numeric / a.impressions_28d, 4) else 0 end
  ) order by c.sort_order asc), '[]'::jsonb)
  into v_categories
  from public.seo_categories c
  left join (
    select
      q.category_slug,
      count(*) filter (where s.latest_pos_x100 is not null or q.is_manual_target) as kw_count,
      count(*) filter (where s.latest_pos_x100 between 100 and 1050) as top_10,
      count(*) filter (where s.movement_status = 'improved') as improved,
      count(*) filter (where s.movement_status = 'declining') as declining,
      coalesce(sum(s.clicks_28d), 0) as clicks_28d,
      coalesce(sum(s.impressions_28d), 0) as impressions_28d,
      case when coalesce(sum(case when s.rolling_28d_pos_x100 is not null then s.impressions_28d else 0 end), 0) > 0
           then round((sum(case when s.rolling_28d_pos_x100 is not null then s.rolling_28d_pos_x100::numeric * s.impressions_28d else 0 end)
                / sum(case when s.rolling_28d_pos_x100 is not null then s.impressions_28d else 0 end)) / 100.0, 2)
           else null end as avg_pos
    from public.seo_queries q
    left join public.seo_query_latest_snapshot s
      on s.site_id = q.site_id and s.query_id = q.id and s.device = p_device
    where q.site_id = p_site_id
    group by q.category_slug
  ) a on a.category_slug = c.slug
  where c.site_id = p_site_id;

  -- Top 50 starred commercial watchlist keywords
  select coalesce(jsonb_agg(row_obj), '[]'::jsonb)
  into v_favourites
  from (
    select jsonb_build_object(
      'query_id', q.id,
      'query', q.query,
      'category_slug', q.category_slug,
      'category_label', coalesce(c.label, q.category_slug),
      'is_favourite', true,
      'is_manual_target', q.is_manual_target,
      'latest_date', s.latest_date,
      'is_stale', coalesce(s.is_stale, false),
      'days_since_observed', s.days_since_observed,
      'latest_position', case when s.latest_pos_x100 is not null then round(s.latest_pos_x100::numeric / 100.0, 2) else null end,
      'delta_1d', case when s.delta_1d_x100 is not null then round(s.delta_1d_x100::numeric / 100.0, 2) else null end,
      'last_observed_delta', case when s.last_observed_delta_x100 is not null then round(s.last_observed_delta_x100::numeric / 100.0, 2) else null end,
      'last_observed_gap_days', s.last_observed_gap_days,
      'delta_7d', case when s.delta_7d_x100 is not null then round(s.delta_7d_x100::numeric / 100.0, 2) else null end,
      'delta_28d', case when s.delta_28d_x100 is not null then round(s.delta_28d_x100::numeric / 100.0, 2) else null end,
      'impressions_28d', coalesce(s.impressions_28d, 0),
      'clicks_28d', coalesce(s.clicks_28d, 0),
      'movement_status', coalesce(s.movement_status, 'unobserved')
    ) as row_obj
    from public.seo_queries q
    left join public.seo_query_latest_snapshot s
      on s.site_id = q.site_id and s.query_id = q.id and s.device = p_device
    left join public.seo_categories c
      on c.site_id = q.site_id and c.slug = q.category_slug
    where q.site_id = p_site_id and q.is_favourite = true
    order by coalesce(s.impressions_28d, 0) desc, q.id asc
    limit 50
  ) fav;

  return jsonb_build_object(
    'anchor_date', v_anchor,
    'headline', v_headline,
    'daily_series', v_series,
    'provisional_latest', v_provisional,
    'category_summary', v_categories,
    'favourites', v_favourites
  );
end;
$$;

revoke all on function public.seo_get_overview_aggregates(smallint, smallint, integer) from public, anon, authenticated;
grant execute on function public.seo_get_overview_aggregates(smallint, smallint, integer) to service_role;

-- Zero-truncation SQL paginated keyword search, filter, and sort
create or replace function public.seo_query_keywords_page(
  p_site_id smallint,
  p_device smallint default 0,
  p_search text default '',
  p_category text default 'all',
  p_movement text default 'all',
  p_band text default 'all',
  p_favourites_only boolean default false,
  p_manual_only boolean default false,
  p_min_impressions integer default 0,
  p_sort_by text default 'impressions_28d',
  p_sort_dir text default 'desc',
  p_limit integer default 50,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_search text := lower(trim(coalesce(p_search, '')));
  v_dir text := case when lower(coalesce(p_sort_dir, 'desc')) = 'asc' then 'asc' else 'desc' end;
  v_limit integer := greatest(1, least(2000, coalesce(p_limit, 50)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_total integer := 0;
  v_rows jsonb := '[]'::jsonb;
begin
  with base as (
    select
      q.id as query_id,
      q.query,
      q.category_slug,
      coalesce(c.label, q.category_slug) as category_label,
      q.category_locked,
      q.is_favourite,
      q.is_manual_target,
      q.first_seen_date,
      q.last_seen_date,
      s.latest_date,
      coalesce(s.is_stale, false) as is_stale,
      s.days_since_observed,
      s.prev_date,
      s.latest_pos_x100,
      s.prev_pos_x100,
      s.prev_observed_date,
      s.prev_observed_pos_x100,
      s.last_observed_delta_x100,
      s.last_observed_gap_days,
      s.delta_1d_x100,
      s.delta_7d_x100,
      s.delta_28d_x100,
      s.delta_90d_x100,
      s.rolling_7d_pos_x100,
      s.rolling_28d_pos_x100,
      coalesce(s.clicks_28d, 0) as clicks_28d,
      coalesce(s.impressions_28d, 0) as impressions_28d,
      coalesce(s.clicks_prev_28d, 0) as clicks_prev_28d,
      coalesce(s.impressions_prev_28d, 0) as impressions_prev_28d,
      case when coalesce(s.impressions_28d, 0) > 0
           then round(s.clicks_28d::numeric / s.impressions_28d, 4) else 0 end as ctr_28d,
      coalesce(p.url, '') as ranking_page,
      coalesce(p.path, '') as ranking_path,
      coalesce(s.movement_status, 'unobserved') as movement_status,
      case
        when s.latest_pos_x100 is null then 'unobserved'
        when s.latest_pos_x100 <= 350 then '1-3'
        when s.latest_pos_x100 <= 1050 then '4-10'
        when s.latest_pos_x100 <= 2050 then '11-20'
        when s.latest_pos_x100 <= 5050 then '21-50'
        when s.latest_pos_x100 <= 10050 then '51-100'
        else '100+'
      end as position_band
    from public.seo_queries q
    left join public.seo_query_latest_snapshot s
      on s.site_id = q.site_id and s.query_id = q.id and s.device = p_device
    left join public.seo_pages p
      on p.site_id = q.site_id and p.id = s.top_page_id
    left join public.seo_categories c
      on c.site_id = q.site_id and c.slug = q.category_slug
    where q.site_id = p_site_id
      and (s.query_id is not null or q.is_manual_target = true)
  ),
  filtered as (
    select * from base
    where (v_search = '' or lower(query) like '%' || v_search || '%' or lower(ranking_page) like '%' || v_search || '%' or lower(category_label) like '%' || v_search || '%')
      and (coalesce(p_category, 'all') = 'all' or category_slug = p_category)
      and (coalesce(p_movement, 'all') = 'all' or movement_status = p_movement)
      and (coalesce(p_band, 'all') = 'all' or position_band = p_band)
      and (not coalesce(p_favourites_only, false) or is_favourite = true)
      and (not coalesce(p_manual_only, false) or is_manual_target = true)
      and impressions_28d >= greatest(0, coalesce(p_min_impressions, 0))
  )
  select
    (select count(*)::integer from filtered),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'query_id', f.query_id,
        'query', f.query,
        'category_slug', f.category_slug,
        'category_label', f.category_label,
        'category_locked', f.category_locked,
        'is_favourite', f.is_favourite,
        'is_manual_target', f.is_manual_target,
        'first_seen_date', f.first_seen_date,
        'last_seen_date', f.last_seen_date,
        'latest_date', f.latest_date,
        'is_stale', f.is_stale,
        'days_since_observed', f.days_since_observed,
        'latest_position', case when f.latest_pos_x100 is not null then round(f.latest_pos_x100::numeric / 100.0, 2) else null end,
        'previous_position', case when f.prev_pos_x100 is not null then round(f.prev_pos_x100::numeric / 100.0, 2) else null end,
        'prev_observed_date', f.prev_observed_date,
        'prev_observed_position', case when f.prev_observed_pos_x100 is not null then round(f.prev_observed_pos_x100::numeric / 100.0, 2) else null end,
        'last_observed_delta', case when f.last_observed_delta_x100 is not null then round(f.last_observed_delta_x100::numeric / 100.0, 2) else null end,
        'last_observed_gap_days', f.last_observed_gap_days,
        'delta_1d', case when f.delta_1d_x100 is not null then round(f.delta_1d_x100::numeric / 100.0, 2) else null end,
        'delta_7d', case when f.delta_7d_x100 is not null then round(f.delta_7d_x100::numeric / 100.0, 2) else null end,
        'delta_28d', case when f.delta_28d_x100 is not null then round(f.delta_28d_x100::numeric / 100.0, 2) else null end,
        'delta_90d', case when f.delta_90d_x100 is not null then round(f.delta_90d_x100::numeric / 100.0, 2) else null end,
        'rolling_7d_position', case when f.rolling_7d_pos_x100 is not null then round(f.rolling_7d_pos_x100::numeric / 100.0, 2) else null end,
        'rolling_28d_position', case when f.rolling_28d_pos_x100 is not null then round(f.rolling_28d_pos_x100::numeric / 100.0, 2) else null end,
        'clicks_28d', f.clicks_28d,
        'impressions_28d', f.impressions_28d,
        'ctr_28d', f.ctr_28d,
        'ranking_page', f.ranking_page,
        'ranking_path', f.ranking_path,
        'position_band', f.position_band,
        'movement_status', f.movement_status
      ))
      from (
        select * from filtered
        order by
          case when p_sort_by = 'query' and v_dir = 'asc' then query end asc,
          case when p_sort_by = 'query' and v_dir = 'desc' then query end desc,
          case when p_sort_by = 'latest_position' and v_dir = 'asc' then latest_pos_x100 end asc nulls last,
          case when p_sort_by = 'latest_position' and v_dir = 'desc' then latest_pos_x100 end desc nulls last,
          case when p_sort_by = 'previous_position' and v_dir = 'asc' then prev_pos_x100 end asc nulls last,
          case when p_sort_by = 'previous_position' and v_dir = 'desc' then prev_pos_x100 end desc nulls last,
          case when p_sort_by = 'delta_1d' and v_dir = 'asc' then delta_1d_x100 end asc nulls last,
          case when p_sort_by = 'delta_1d' and v_dir = 'desc' then delta_1d_x100 end desc nulls last,
          case when p_sort_by = 'delta_7d' and v_dir = 'asc' then delta_7d_x100 end asc nulls last,
          case when p_sort_by = 'delta_7d' and v_dir = 'desc' then delta_7d_x100 end desc nulls last,
          case when p_sort_by = 'delta_28d' and v_dir = 'asc' then delta_28d_x100 end asc nulls last,
          case when p_sort_by = 'delta_28d' and v_dir = 'desc' then delta_28d_x100 end desc nulls last,
          case when p_sort_by = 'delta_90d' and v_dir = 'asc' then delta_90d_x100 end asc nulls last,
          case when p_sort_by = 'delta_90d' and v_dir = 'desc' then delta_90d_x100 end desc nulls last,
          case when p_sort_by = 'clicks_28d' and v_dir = 'asc' then clicks_28d end asc,
          case when p_sort_by = 'clicks_28d' and v_dir = 'desc' then clicks_28d end desc,
          case when p_sort_by = 'ctr_28d' and v_dir = 'asc' then ctr_28d end asc,
          case when p_sort_by = 'ctr_28d' and v_dir = 'desc' then ctr_28d end desc,
          case when p_sort_by = 'impressions_28d' and v_dir = 'asc' then impressions_28d end asc,
          case when p_sort_by = 'impressions_28d' and v_dir = 'desc' then impressions_28d end desc,
          impressions_28d desc,
          query_id asc
        limit v_limit offset v_offset
      ) f
    ), '[]'::jsonb)
  into v_total, v_rows;

  return jsonb_build_object('total', v_total, 'rows', v_rows);
end;
$$;

revoke all on function public.seo_query_keywords_page(smallint, smallint, text, text, text, text, boolean, boolean, integer, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.seo_query_keywords_page(smallint, smallint, text, text, text, text, boolean, boolean, integer, text, text, integer, integer) to service_role;

-- Zero-truncation SQL Opportunities & Warnings across the ENTIRE finalised dataset
create or replace function public.seo_get_opportunities(
  p_site_id smallint,
  p_device smallint default 0,
  p_min_impressions integer default 20,
  p_anchor_date date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_anchor date;
  v_min integer := greatest(1, coalesce(p_min_impressions, 20));
  v_split28 date;
  v_start56 date;
  v_improvements jsonb;
  v_declines jsonb;
  v_new jsonb;
  v_disappeared jsonb;
  v_page_one jsonb;
  v_low_ctr jsonb;
  v_sustained jsonb;
  v_pages_losing jsonb;
  v_cannibalisation jsonb;
begin
  if p_anchor_date is not null then
    v_anchor := p_anchor_date;
  else
    select max(report_date) into v_anchor
      from public.seo_daily_site_metrics
     where site_id = p_site_id and device = p_device and is_finalized = true;
    v_anchor := coalesce(v_anchor, current_date);
  end if;

  v_split28 := v_anchor - 27;
  v_start56 := v_anchor - 55;

  -- Helper CTE over full finalised snapshots
  with full_snap as (
    select
      s.query_id,
      q.query,
      q.category_slug,
      coalesce(c.label, q.category_slug) as category_label,
      s.latest_date,
      s.is_stale,
      s.days_since_observed,
      case when s.latest_pos_x100 is not null then round(s.latest_pos_x100::numeric / 100.0, 2) else null end as latest_position,
      case when s.rolling_7d_pos_x100 is not null then round(s.rolling_7d_pos_x100::numeric / 100.0, 2) else null end as rolling_7d_position,
      case when s.rolling_28d_pos_x100 is not null then round(s.rolling_28d_pos_x100::numeric / 100.0, 2) else null end as rolling_28d_position,
      case when s.rolling_prev_28d_pos_x100 is not null then round(s.rolling_prev_28d_pos_x100::numeric / 100.0, 2) else null end as rolling_prev_28d_position,
      case when s.delta_7d_x100 is not null then round(s.delta_7d_x100::numeric / 100.0, 2) else null end as delta_7d,
      case when s.delta_28d_x100 is not null then round(s.delta_28d_x100::numeric / 100.0, 2) else null end as delta_28d,
      s.clicks_28d,
      s.impressions_28d,
      s.clicks_prev_28d,
      s.impressions_prev_28d,
      case when s.impressions_28d > 0 then round(s.clicks_28d::numeric / s.impressions_28d, 4) else 0 end as ctr_28d,
      coalesce(p.path, '') as ranking_path,
      s.movement_status
    from public.seo_query_latest_snapshot s
    join public.seo_queries q on q.id = s.query_id and q.site_id = s.site_id
    left join public.seo_categories c on c.site_id = s.site_id and c.slug = q.category_slug
    left join public.seo_pages p on p.site_id = s.site_id and p.id = s.top_page_id
    where s.site_id = p_site_id and s.device = p_device
  )
  select
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select * from full_snap where impressions_28d >= v_min and coalesce(delta_28d, delta_7d, 0) >= 1.5
      order by coalesce(delta_28d, delta_7d, 0) desc, impressions_28d desc limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select * from full_snap where impressions_28d >= v_min and coalesce(delta_28d, delta_7d, 0) <= -1.5
      order by coalesce(delta_28d, delta_7d, 0) asc, impressions_28d desc limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select * from full_snap where movement_status = 'new' and impressions_28d >= greatest(5, v_min / 2)
      order by impressions_28d desc limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select * from full_snap where movement_status = 'disappeared' and impressions_prev_28d >= v_min
      order by impressions_prev_28d desc limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select * from full_snap
       where coalesce(rolling_28d_position, latest_position) > 10.5
         and coalesce(rolling_28d_position, latest_position) <= 20.5
         and impressions_28d >= v_min
       order by impressions_28d desc limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select
        f.*,
        bench.expected_ctr,
        greatest(0, round(f.impressions_28d * (bench.expected_ctr - f.ctr_28d)))::integer as estimated_missed_clicks_28d
      from full_snap f
      cross join lateral (
        select case
          when coalesce(f.rolling_28d_position, f.latest_position) <= 1.5 then 0.22
          when coalesce(f.rolling_28d_position, f.latest_position) <= 2.5 then 0.13
          when coalesce(f.rolling_28d_position, f.latest_position) <= 3.5 then 0.09
          when coalesce(f.rolling_28d_position, f.latest_position) <= 5.5 then 0.055
          when coalesce(f.rolling_28d_position, f.latest_position) <= 8.5 then 0.03
          when coalesce(f.rolling_28d_position, f.latest_position) <= 10.5 then 0.018
          else 0.008
        end as expected_ctr
      ) bench
      where coalesce(f.rolling_28d_position, f.latest_position) is not null
        and coalesce(f.rolling_28d_position, f.latest_position) <= 15.0
        and f.impressions_28d >= greatest(50, v_min * 2)
        and f.ctr_28d < bench.expected_ctr * 0.55
      order by greatest(0, round(f.impressions_28d * (bench.expected_ctr - f.ctr_28d))) desc
      limit 40
    ) t), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(t)) from (
      select
        f.*,
        round(f.rolling_7d_position - f.rolling_prev_28d_position, 2) as sustained_drop
      from full_snap f
      where f.impressions_28d >= v_min
        and f.rolling_7d_position is not null
        and f.rolling_prev_28d_position is not null
        and (f.rolling_7d_position - f.rolling_prev_28d_position) >= 2.0
        and (f.rolling_28d_position is null or f.rolling_28d_position > f.rolling_prev_28d_position)
      order by (f.rolling_7d_position - f.rolling_prev_28d_position) desc, f.impressions_28d desc
      limit 40
    ) t), '[]'::jsonb)
  into v_improvements, v_declines, v_new, v_disappeared, v_page_one, v_low_ctr, v_sustained;

  -- Pages losing organic traffic (exact finalised page-level metrics across ALL pages)
  with page_agg as (
    select
      m.page_id,
      p.url,
      p.path,
      coalesce(sum(case when m.report_date >= v_split28 then m.clicks else 0 end), 0)::integer as clicks_28d,
      coalesce(sum(case when m.report_date < v_split28 then m.clicks else 0 end), 0)::integer as clicks_prev_28d,
      coalesce(sum(case when m.report_date >= v_split28 then m.impressions else 0 end), 0)::integer as impressions_28d,
      coalesce(sum(case when m.report_date < v_split28 then m.impressions else 0 end), 0)::integer as impressions_prev_28d,
      case when sum(case when m.report_date >= v_split28 then m.impressions else 0 end) > 0
           then round((sum(case when m.report_date >= v_split28 then m.pos_x100::numeric * m.impressions else 0 end)
                / sum(case when m.report_date >= v_split28 then m.impressions else 0 end)) / 100.0, 2)
           else null end as pos_28d,
      case when sum(case when m.report_date < v_split28 then m.impressions else 0 end) > 0
           then round((sum(case when m.report_date < v_split28 then m.pos_x100::numeric * m.impressions else 0 end)
                / sum(case when m.report_date < v_split28 then m.impressions else 0 end)) / 100.0, 2)
           else null end as pos_prev_28d
    from public.seo_daily_page_metrics m
    join public.seo_pages p on p.id = m.page_id and p.site_id = m.site_id
    where m.site_id = p_site_id
      and m.is_finalized = true
      and m.report_date >= v_start56
      and m.report_date <= v_anchor
    group by m.page_id, p.url, p.path
  )
  select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
  into v_pages_losing
  from (
    select
      page_id, url, path, clicks_28d, clicks_prev_28d,
      (clicks_28d - clicks_prev_28d) as click_delta,
      case when clicks_prev_28d > 0 then round(((clicks_prev_28d - clicks_28d)::numeric / clicks_prev_28d) * 100.0, 1) else 0 end as click_drop_pct,
      impressions_28d, impressions_prev_28d,
      (impressions_28d - impressions_prev_28d) as impression_delta,
      case when impressions_prev_28d > 0 then round(((impressions_prev_28d - impressions_28d)::numeric / impressions_prev_28d) * 100.0, 1) else 0 end as impression_drop_pct,
      pos_28d, pos_prev_28d
    from page_agg
    where impressions_prev_28d >= greatest(40, v_min * 2)
      and ((clicks_prev_28d - clicks_28d) >= 3 or (impressions_prev_28d - impressions_28d)::numeric / impressions_prev_28d >= 0.20)
    order by (clicks_28d - clicks_prev_28d) asc, (impressions_28d - impressions_prev_28d) asc
    limit 40
  ) t;

  -- Keyword cannibalisation across ALL finalised query-page rows in last 28d (zero 10k row cap)
  with qp as (
    select
      m.query_id,
      m.page_id,
      sum(m.clicks)::integer as clicks,
      sum(m.impressions)::integer as impressions,
      round((sum(m.pos_x100::numeric * m.impressions) / nullif(sum(m.impressions), 0)) / 100.0, 2) as avg_pos
    from public.seo_daily_query_page_metrics m
    where m.site_id = p_site_id
      and m.is_finalized = true
      and m.report_date >= v_split28
      and m.report_date <= v_anchor
    group by m.query_id, m.page_id
  ),
  ranked as (
    select
      qp.*,
      p.url,
      p.path,
      sum(qp.impressions) over (partition by qp.query_id) as total_impressions,
      sum(qp.clicks) over (partition by qp.query_id) as total_clicks,
      count(*) over (partition by qp.query_id) as page_count,
      row_number() over (partition by qp.query_id order by qp.impressions desc, qp.clicks desc, qp.page_id asc) as rn
    from qp
    join public.seo_pages p on p.id = qp.page_id and p.site_id = p_site_id
  ),
  flagged as (
    select
      r.query_id,
      q.query,
      q.category_slug,
      max(r.total_impressions)::integer as total_impressions,
      max(r.total_clicks)::integer as total_clicks,
      max(r.page_count)::integer as page_count,
      max(case when r.rn = 1 then r.url end) as primary_url,
      max(case when r.rn = 1 then r.path end) as primary_path,
      round(max(case when r.rn = 1 then r.impressions else 0 end)::numeric / nullif(max(r.total_impressions), 0), 3) as primary_share,
      round((max(r.total_impressions) - max(case when r.rn = 1 then r.impressions else 0 end))::numeric / nullif(max(r.total_impressions), 0), 3) as secondary_share
    from ranked r
    join public.seo_queries q on q.id = r.query_id and q.site_id = p_site_id
    where r.page_count >= 2
      and r.total_impressions >= greatest(25, v_min)
    group by r.query_id, q.query, q.category_slug
  )
  select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
  into v_cannibalisation
  from (
    select * from flagged
     where secondary_share >= 0.15
     order by (total_impressions * secondary_share) desc
     limit 40
  ) t;

  return jsonb_build_object(
    'anchor_date', v_anchor,
    'min_impressions_threshold', v_min,
    'biggest_improvements', v_improvements,
    'biggest_declines', v_declines,
    'newly_discovered', v_new,
    'disappeared_keywords', v_disappeared,
    'page_one_opportunities', v_page_one,
    'low_ctr_opportunities', v_low_ctr,
    'pages_losing_traffic', v_pages_losing,
    'keyword_cannibalisation', v_cannibalisation,
    'sustained_declines', v_sustained
  );
end;
$$;

revoke all on function public.seo_get_opportunities(smallint, smallint, integer, date) from public, anon, authenticated;
grant execute on function public.seo_get_opportunities(smallint, smallint, integer, date) to service_role;
