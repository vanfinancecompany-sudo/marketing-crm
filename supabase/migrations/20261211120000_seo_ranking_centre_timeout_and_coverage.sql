-- SEO Ranking Centre production hardening:
-- 1. Eliminates statement timeout on Rent2Buy snapshot refresh by replacing 7 separate scans +
--    self-join + full partition delete/insert with a single PK-range window/aggregate pass,
--    diff-safe upsert, and function-scoped statement_timeout (zero infrastructure cost increase).
-- 2. Adds PK prefix device predicates in seo_commit_staged_date for instant index seeks.
-- 3. Adds atomic seo_upsert_dictionary_terms RPC to replace multi-roundtrip dictionary lookups
--    and fix first_seen_date/last_seen_date updates on GENERATED ALWAYS AS IDENTITY tables.
-- 4. Adds explicit imported date coverage & incomplete-period metadata to overview & opportunities RPCs,
--    distinguishing latest-day observations, stale observations, and partial 7d/28d/90d windows.
-- 5. Non-destructive: preserves 100% of existing imported data, 150 MiB ceiling, and disabled backfill.

-- Atomic dictionary upsert (queries + pages) in one round-trip with LEAST/GREATEST date tracking
create or replace function public.seo_upsert_dictionary_terms(
  p_site_id smallint,
  p_report_date date,
  p_is_finalized boolean,
  p_queries jsonb default '[]'::jsonb,
  p_pages jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  v_queries jsonb := '[]'::jsonb;
  v_pages jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_queries) = 'array' and jsonb_array_length(p_queries) > 0 then
    with incoming as (
      select distinct on (q_text)
        q_text,
        coalesce(nullif(trim(elem->>'category_slug'), ''), 'other-keywords') as cat_slug
      from jsonb_array_elements(p_queries) as elem
      cross join lateral (select trim(coalesce(elem->>'query', '')) as q_text) t
      where q_text <> ''
      order by q_text
    ),
    upserted as (
      insert into public.seo_queries (site_id, query, category_slug, first_seen_date, last_seen_date)
      select
        p_site_id,
        inc.q_text,
        inc.cat_slug,
        case when p_is_finalized then p_report_date else null end,
        case when p_is_finalized then p_report_date else null end
      from incoming inc
      on conflict (site_id, query) do update
        set first_seen_date = case
              when p_is_finalized then least(coalesce(public.seo_queries.first_seen_date, p_report_date), p_report_date)
              else public.seo_queries.first_seen_date
            end,
            last_seen_date = case
              when p_is_finalized then greatest(coalesce(public.seo_queries.last_seen_date, p_report_date), p_report_date)
              else public.seo_queries.last_seen_date
            end
      returning id, query
    )
    select coalesce(jsonb_agg(jsonb_build_object('id', id, 'query', query)), '[]'::jsonb)
      into v_queries
      from upserted;
  end if;

  if jsonb_typeof(p_pages) = 'array' and jsonb_array_length(p_pages) > 0 then
    with incoming as (
      select distinct on (u_text)
        u_text,
        coalesce(nullif(trim(elem->>'path'), ''), '/') as p_path
      from jsonb_array_elements(p_pages) as elem
      cross join lateral (select trim(coalesce(elem->>'url', '')) as u_text) t
      where u_text <> ''
      order by u_text
    ),
    upserted as (
      insert into public.seo_pages (site_id, url, path, first_seen_date, last_seen_date)
      select
        p_site_id,
        inc.u_text,
        inc.p_path,
        case when p_is_finalized then p_report_date else null end,
        case when p_is_finalized then p_report_date else null end
      from incoming inc
      on conflict (site_id, url) do update
        set first_seen_date = case
              when p_is_finalized then least(coalesce(public.seo_pages.first_seen_date, p_report_date), p_report_date)
              else public.seo_pages.first_seen_date
            end,
            last_seen_date = case
              when p_is_finalized then greatest(coalesce(public.seo_pages.last_seen_date, p_report_date), p_report_date)
              else public.seo_pages.last_seen_date
            end
      returning id, url
    )
    select coalesce(jsonb_agg(jsonb_build_object('id', id, 'url', url)), '[]'::jsonb)
      into v_pages
      from upserted;
  end if;

  return jsonb_build_object('queries', v_queries, 'pages', v_pages);
end;
$$;

revoke all on function public.seo_upsert_dictionary_terms(smallint, date, boolean, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.seo_upsert_dictionary_terms(smallint, date, boolean, jsonb, jsonb) to service_role;

-- Atomic per-date reconciliation with PK-prefix device seeks and scoped statement_timeout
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
set statement_timeout = '30s'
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
  select exists(
    select 1 from public.seo_daily_site_metrics
     where site_id = p_site_id
       and device in (0, 1, 2, 3)
       and report_date = p_report_date
       and is_finalized = true
  ) into already_final;

  if already_final and not p_is_finalized then
    delete from public.seo_stage_daily_site_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_query_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_page_metrics where run_id = p_run_id;
    delete from public.seo_stage_daily_query_page_metrics where run_id = p_run_id;
    return jsonb_build_object('skipped_downgrade', true, 'rows_written', 0);
  end if;

  -- 1. Sitewide daily totals (PK-aligned seek on site_id, device, report_date)
  delete from public.seo_daily_site_metrics
   where site_id = p_site_id
     and device in (0, 1, 2, 3)
     and report_date = p_report_date;

  insert into public.seo_daily_site_metrics (
    site_id, report_date, device, is_finalized, clicks, impressions, pos_x100, total_keywords, updated_at
  )
  select site_id, report_date, device, is_finalized, clicks, impressions, pos_x100, total_keywords, now()
    from public.seo_stage_daily_site_metrics
   where run_id = p_run_id and site_id = p_site_id and report_date = p_report_date;
  get diagnostics ins_site = row_count;

  -- 2. Property-level query metrics (PK-aligned seek on site_id, device, report_date)
  if p_replace_devices then
    delete from public.seo_daily_query_metrics
     where site_id = p_site_id
       and device in (0, 1, 2, 3)
       and report_date = p_report_date;
  else
    delete from public.seo_daily_query_metrics
     where site_id = p_site_id
       and device = 0
       and report_date = p_report_date;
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

-- Storage measurement with scoped statement_timeout
create or replace function public.seo_measure_storage_bytes()
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '30s'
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

-- Retention pruning with scoped statement_timeout
create or replace function public.seo_prune_retention(
  p_site_id smallint,
  p_device_days integer default 90,
  p_query_page_days integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '30s'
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

-- Single-pass finalised snapshot refresh:
-- Replaces 7 separate scans + prev_observed self-join + full delete/insert with ONE PK-range scan
-- over seo_daily_query_metrics (56d window) + optional 11d 90d-ref slice + upsert + orphan cleanup.
-- Strictly excludes provisional rows (is_finalized = true only) and prevents self-date deltas on stale terms.
create or replace function public.seo_refresh_query_snapshots(
  p_site_id smallint,
  p_device smallint,
  p_as_of_date date
)
returns integer
language plpgsql
security definer
set search_path = ''
set statement_timeout = '45s'
as $$
declare
  affected integer := 0;
  v_run_ts timestamptz := clock_timestamp();
  d_prev date := p_as_of_date - 1;
  d_7 date := p_as_of_date - 7;
  d_28 date := p_as_of_date - 28;
  d_90 date := p_as_of_date - 90;
  v_earliest_final date;
  v_has_90d_slice boolean := false;
begin
  select min(report_date)
    into v_earliest_final
    from public.seo_daily_site_metrics
   where site_id = p_site_id
     and device = p_device
     and is_finalized = true;

  select exists(
    select 1
      from public.seo_daily_site_metrics
     where site_id = p_site_id
       and device = p_device
       and is_finalized = true
       and report_date between d_90 - 7 and d_90 + 3
  ) into v_has_90d_slice;

  with win56_raw as (
    select
      m.query_id,
      m.report_date,
      m.pos_x100,
      m.clicks,
      m.impressions,
      m.top_page_id,
      row_number() over (partition by m.query_id order by m.report_date desc) as rn
    from public.seo_daily_query_metrics m
    where m.site_id = p_site_id
      and m.device = p_device
      and m.is_finalized = true
      and m.report_date > p_as_of_date - 56
      and m.report_date <= p_as_of_date
  ),
  agg56 as (
    select
      query_id,
      max(report_date) filter (where rn = 1 and report_date >= p_as_of_date - 14) as latest_date,
      max(pos_x100) filter (where rn = 1 and report_date >= p_as_of_date - 14) as latest_pos_x100,
      max(clicks) filter (where rn = 1 and report_date >= p_as_of_date - 14) as clicks_latest,
      max(impressions) filter (where rn = 1 and report_date >= p_as_of_date - 14) as impressions_latest,
      max(top_page_id) filter (where rn = 1 and report_date >= p_as_of_date - 14) as top_page_id,
      max(report_date) filter (where report_date = d_prev) as prev_date,
      max(pos_x100) filter (where report_date = d_prev) as prev_pos_x100,
      max(report_date) filter (where rn = 2) as rn2_date,
      max(pos_x100) filter (where rn = 2) as rn2_pos_x100,
      (array_agg(pos_x100 order by abs(report_date - d_7) asc, report_date desc)
        filter (where report_date between d_7 - 3 and d_7 + 1))[1] as raw_pos_7d_x100,
      (array_agg(report_date order by abs(report_date - d_7) asc, report_date desc)
        filter (where report_date between d_7 - 3 and d_7 + 1))[1] as raw_ref_7d_date,
      (array_agg(pos_x100 order by abs(report_date - d_28) asc, report_date desc)
        filter (where report_date between d_28 - 4 and d_28 + 2))[1] as raw_pos_28d_x100,
      (array_agg(report_date order by abs(report_date - d_28) asc, report_date desc)
        filter (where report_date between d_28 - 4 and d_28 + 2))[1] as raw_ref_28d_date,
      sum(case when report_date > p_as_of_date - 7 then impressions else 0 end) as imp_7d,
      sum(case when report_date > p_as_of_date - 7 then pos_x100::bigint * impressions else 0 end) as wpos_7d,
      sum(case when report_date > p_as_of_date - 28 then clicks else 0 end)::integer as clicks_28d,
      sum(case when report_date > p_as_of_date - 28 then impressions else 0 end)::integer as impressions_28d,
      sum(case when report_date > p_as_of_date - 28 then pos_x100::bigint * impressions else 0 end) as wpos_28d,
      sum(case when report_date <= p_as_of_date - 28 then clicks else 0 end)::integer as clicks_prev_28d,
      sum(case when report_date <= p_as_of_date - 28 then impressions else 0 end)::integer as impressions_prev_28d,
      sum(case when report_date <= p_as_of_date - 28 then pos_x100::bigint * impressions else 0 end) as wpos_prev_28d
    from win56_raw
    group by query_id
  ),
  ref_90d as (
    select distinct on (query_id)
      query_id,
      report_date as ref_90d_date,
      pos_x100 as pos_90d_x100
    from public.seo_daily_query_metrics
    where v_has_90d_slice
      and site_id = p_site_id
      and device = p_device
      and is_finalized = true
      and report_date between d_90 - 7 and d_90 + 3
    order by query_id, abs(report_date - d_90) asc, report_date desc
  ),
  active_queries as (
    select q.id as query_id, q.first_seen_date, q.is_manual_target
    from public.seo_queries q
    where q.site_id = p_site_id
      and (
        q.is_manual_target = true
        or exists (select 1 from agg56 a where a.query_id = q.id)
      )
  ),
  computed as (
    select
      p_site_id as site_id,
      p_device as device,
      q.query_id,
      a.top_page_id,
      p_as_of_date as as_of_date,
      a.latest_date,
      (a.latest_date is not null and a.latest_date < p_as_of_date) as is_stale,
      case when a.latest_date is not null then (p_as_of_date - a.latest_date)::smallint else null end as days_since_observed,
      case when a.latest_date = p_as_of_date then a.prev_date else null end as prev_date,
      a.latest_pos_x100,
      case when a.latest_date = p_as_of_date then a.prev_pos_x100 else null end as prev_pos_x100,
      case
        when a.latest_date is not null and a.rn2_date is not null and (a.latest_date - a.rn2_date) <= 28
        then a.rn2_date else null
      end as prev_observed_date,
      case
        when a.latest_date is not null and a.rn2_date is not null and (a.latest_date - a.rn2_date) <= 28
        then a.rn2_pos_x100 else null
      end as prev_observed_pos_x100,
      case
        when a.latest_date is not null and a.latest_pos_x100 is not null
             and a.rn2_date is not null and (a.latest_date - a.rn2_date) <= 28
             and a.rn2_pos_x100 is not null
        then a.rn2_pos_x100 - a.latest_pos_x100 else null
      end as last_observed_delta_x100,
      case
        when a.latest_date is not null and a.rn2_date is not null and (a.latest_date - a.rn2_date) <= 28
        then (a.latest_date - a.rn2_date)::smallint else null
      end as last_observed_gap_days,
      case when a.latest_date is not null and a.raw_ref_7d_date < a.latest_date then a.raw_pos_7d_x100 else null end as pos_7d_x100,
      case when a.latest_date is not null and a.raw_ref_28d_date < a.latest_date then a.raw_pos_28d_x100 else null end as pos_28d_x100,
      case when a.latest_date is not null and r90.ref_90d_date < a.latest_date then r90.pos_90d_x100 else null end as pos_90d_x100,
      case
        when a.latest_date = p_as_of_date and a.latest_pos_x100 is not null and a.prev_pos_x100 is not null
        then a.prev_pos_x100 - a.latest_pos_x100 else null
      end as delta_1d_x100,
      case
        when a.latest_date is not null and a.latest_pos_x100 is not null
             and a.raw_ref_7d_date < a.latest_date and a.raw_pos_7d_x100 is not null
        then a.raw_pos_7d_x100 - a.latest_pos_x100 else null
      end as delta_7d_x100,
      case
        when a.latest_date is not null and a.latest_pos_x100 is not null
             and a.raw_ref_28d_date < a.latest_date and a.raw_pos_28d_x100 is not null
        then a.raw_pos_28d_x100 - a.latest_pos_x100 else null
      end as delta_28d_x100,
      case
        when a.latest_date is not null and a.latest_pos_x100 is not null
             and r90.ref_90d_date < a.latest_date and r90.pos_90d_x100 is not null
        then r90.pos_90d_x100 - a.latest_pos_x100 else null
      end as delta_90d_x100,
      case when coalesce(a.imp_7d, 0) > 0 then round(a.wpos_7d::numeric / a.imp_7d)::integer else null end as rolling_7d_pos_x100,
      case when coalesce(a.impressions_28d, 0) > 0 then round(a.wpos_28d::numeric / a.impressions_28d)::integer else null end as rolling_28d_pos_x100,
      case when coalesce(a.impressions_prev_28d, 0) > 0 then round(a.wpos_prev_28d::numeric / a.impressions_prev_28d)::integer else null end as rolling_prev_28d_pos_x100,
      coalesce(a.clicks_latest, 0) as clicks_latest,
      coalesce(a.impressions_latest, 0) as impressions_latest,
      coalesce(a.clicks_28d, 0) as clicks_28d,
      coalesce(a.impressions_28d, 0) as impressions_28d,
      coalesce(a.clicks_prev_28d, 0) as clicks_prev_28d,
      coalesce(a.impressions_prev_28d, 0) as impressions_prev_28d,
      case
        when a.latest_pos_x100 is null and coalesce(a.impressions_prev_28d, 0) > 0 then 'disappeared'
        when a.latest_pos_x100 is null then 'unobserved'
        when a.latest_date < p_as_of_date then 'stale'
        when q.first_seen_date is not null
             and v_earliest_final is not null
             and q.first_seen_date > v_earliest_final
             and q.first_seen_date >= p_as_of_date - 7
             and a.rn2_pos_x100 is null then 'new'
        when a.prev_pos_x100 is not null and (a.prev_pos_x100 - a.latest_pos_x100) >= 30 then 'improved'
        when a.prev_pos_x100 is not null and (a.prev_pos_x100 - a.latest_pos_x100) <= -30 then 'declining'
        else 'unchanged'
      end as movement_status
    from active_queries q
    left join agg56 a on a.query_id = q.query_id
    left join ref_90d r90 on r90.query_id = q.query_id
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
    clicks_prev_28d, impressions_prev_28d, movement_status, v_run_ts
  from computed
  on conflict (site_id, device, query_id) do update
    set top_page_id = excluded.top_page_id,
        as_of_date = excluded.as_of_date,
        latest_date = excluded.latest_date,
        is_stale = excluded.is_stale,
        days_since_observed = excluded.days_since_observed,
        prev_date = excluded.prev_date,
        latest_pos_x100 = excluded.latest_pos_x100,
        prev_pos_x100 = excluded.prev_pos_x100,
        prev_observed_date = excluded.prev_observed_date,
        prev_observed_pos_x100 = excluded.prev_observed_pos_x100,
        last_observed_delta_x100 = excluded.last_observed_delta_x100,
        last_observed_gap_days = excluded.last_observed_gap_days,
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
        updated_at = v_run_ts;

  get diagnostics affected = row_count;

  -- Remove any orphaned snapshots no longer present in the 56d window or manual targets
  delete from public.seo_query_latest_snapshot
   where site_id = p_site_id
     and device = p_device
     and updated_at < v_run_ts;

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

-- Overview aggregates with explicit imported coverage, incomplete-period flags, and fresh vs stale counts
create or replace function public.seo_get_overview_aggregates(
  p_site_id smallint,
  p_device smallint default 0,
  p_days integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  v_anchor date;
  v_earliest date;
  v_clamped_days integer := greatest(7, least(485, coalesce(p_days, 90)));
  v_start date;
  v_coverage jsonb;
  v_headline jsonb;
  v_series jsonb;
  v_provisional jsonb;
  v_categories jsonb;
  v_favourites jsonb;
  v_imported_days integer := 0;
  v_days_7d integer := 0;
  v_days_28d integer := 0;
  v_days_prev_28d integer := 0;
  v_days_90d integer := 0;
  v_days_range integer := 0;
  v_has_prev_day boolean := false;
begin
  select min(report_date), max(report_date), count(*)::integer
    into v_earliest, v_anchor, v_imported_days
    from public.seo_daily_site_metrics
   where site_id = p_site_id and device = p_device and is_finalized = true;

  v_start := coalesce(v_anchor, current_date) - (v_clamped_days - 1);

  if v_anchor is not null then
    select
      count(*) filter (where report_date > v_anchor - 7 and report_date <= v_anchor)::integer,
      count(*) filter (where report_date > v_anchor - 28 and report_date <= v_anchor)::integer,
      count(*) filter (where report_date > v_anchor - 56 and report_date <= v_anchor - 28)::integer,
      count(*) filter (where report_date > v_anchor - 90 and report_date <= v_anchor)::integer,
      count(*) filter (where report_date >= v_start and report_date <= v_anchor)::integer,
      coalesce(bool_or(report_date = v_anchor - 1), false)
    into v_days_7d, v_days_28d, v_days_prev_28d, v_days_90d, v_days_range, v_has_prev_day
    from public.seo_daily_site_metrics
    where site_id = p_site_id and device = p_device and is_finalized = true;
  end if;

  v_coverage := jsonb_build_object(
    'earliest_finalized_date', v_earliest,
    'latest_finalized_date', v_anchor,
    'imported_finalized_days', v_imported_days,
    'days_in_7d_window', v_days_7d,
    'days_in_28d_window', v_days_28d,
    'days_in_prev_28d_window', v_days_prev_28d,
    'days_in_90d_window', v_days_90d,
    'days_in_selected_range', v_days_range,
    'selected_range_days', v_clamped_days,
    'is_7d_complete', v_days_7d >= 7,
    'is_28d_complete', v_days_28d >= 28,
    'has_prev_28d_baseline', v_days_prev_28d >= 7,
    'is_90d_complete', v_days_90d >= 90,
    'is_selected_range_complete', v_days_range >= v_clamped_days,
    'has_consecutive_prior_day', v_has_prev_day
  );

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
      and v_anchor is not null
      and report_date > v_anchor - 28
      and report_date <= v_anchor
  )
  select jsonb_build_object(
    'total_observed_keywords', count(*) filter (where latest_pos_x100 is not null),
    'fresh_observed_keywords', count(*) filter (where latest_pos_x100 is not null and is_stale = false),
    'stale_keywords', count(*) filter (where latest_pos_x100 is not null and is_stale = true),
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
    'days_in_28d_window', v_days_28d,
    'overall_avg_position', (select weighted_pos from site28),
    'overall_ctr', case when (select impressions_28d from site28) > 0
                        then round(((select clicks_28d from site28)::numeric / (select impressions_28d from site28)), 4)
                        else 0 end
  ) into v_headline from snap;

  -- Finalised daily chart series ONLY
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
    and v_anchor is not null
    and report_date >= v_start
    and report_date <= v_anchor;

  -- Latest provisional day kept strictly separate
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
    and (v_anchor is null or report_date > v_anchor)
  order by report_date desc
  limit 1;

  -- Exact per-category commercial rollups across ALL keywords
  select coalesce(jsonb_agg(jsonb_build_object(
    'slug', c.slug,
    'label', c.label,
    'is_commercial', c.is_commercial,
    'keyword_count', coalesce(a.kw_count, 0),
    'stale_count', coalesce(a.stale_cnt, 0),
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
      count(*) filter (where s.latest_pos_x100 is not null and s.is_stale = true) as stale_cnt,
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
    'coverage', v_coverage,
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

-- Paginated keyword query with scoped statement_timeout
alter function public.seo_query_keywords_page(smallint, smallint, text, text, text, text, boolean, boolean, integer, text, text, integer, integer)
  set statement_timeout = '30s';

-- Opportunities & Warnings with explicit coverage metadata + scoped statement_timeout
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
set statement_timeout = '30s'
as $$
declare
  v_anchor date;
  v_earliest date;
  v_imported_days integer := 0;
  v_days_28d integer := 0;
  v_days_prev_28d integer := 0;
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
  select min(report_date), max(report_date), count(*)::integer
    into v_earliest, v_anchor, v_imported_days
    from public.seo_daily_site_metrics
   where site_id = p_site_id and device = p_device and is_finalized = true;

  if p_anchor_date is not null then
    v_anchor := p_anchor_date;
  else
    v_anchor := coalesce(v_anchor, current_date);
  end if;

  select
    count(*) filter (where report_date > v_anchor - 28 and report_date <= v_anchor)::integer,
    count(*) filter (where report_date > v_anchor - 56 and report_date <= v_anchor - 28)::integer
  into v_days_28d, v_days_prev_28d
  from public.seo_daily_site_metrics
  where site_id = p_site_id and device = p_device and is_finalized = true;

  v_split28 := v_anchor - 27;
  v_start56 := v_anchor - 55;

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

  -- Pages losing organic traffic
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

  -- Keyword cannibalisation across ALL finalised query-page rows in last 28d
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
    'coverage', jsonb_build_object(
      'earliest_finalized_date', v_earliest,
      'latest_finalized_date', v_anchor,
      'imported_finalized_days', v_imported_days,
      'days_in_28d_window', v_days_28d,
      'days_in_prev_28d_window', v_days_prev_28d,
      'is_28d_complete', v_days_28d >= 28,
      'has_prev_28d_baseline', v_days_prev_28d >= 7
    ),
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
