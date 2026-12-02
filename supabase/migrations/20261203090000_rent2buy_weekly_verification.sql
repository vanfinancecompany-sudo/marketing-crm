-- Weekly Rent2Buy contact verification: one download of every outstanding contact.
-- Outstanding = in the queue (export_id set), not yet verified, not a CRM duplicate
-- or suppressed. Contacts stay outstanding until Verifalia results are uploaded.

-- Adds every never-exported eligible contact to the queue so its results can be
-- uploaded (record_rent2buy_recovery_results only accepts queued contacts). This
-- includes daily-discovery contacts not yet emailed: once queued, the daily CSV
-- claim (export_id is null) skips them, so no contact is exported twice. The
-- shared advisory lock serialises this with the daily claim.
create function public.queue_rent2buy_outstanding_for_verification()
returns integer language plpgsql set search_path = '' as $$
declare
  batch uuid := gen_random_uuid();
  queued integer;
begin
  perform pg_advisory_xact_lock(612012031);
  update public.marketing_rent2buy_recovery r set export_id = batch
  where r.export_id is null and r.verified_at is null
    and public.rent2buy_recovery_exclusion(r) is null;
  get diagnostics queued = row_count;
  return queued;
end;
$$;

-- Read-only keyset page of outstanding emails, so any number of contacts can be
-- downloaded in pages without gaps or repeats.
create function public.rent2buy_outstanding_verification_page(p_after text default '', p_limit integer default 1000)
returns table (email text) language sql stable set search_path = '' as $$
  select r.email from public.marketing_rent2buy_recovery r
  where r.export_id is not null and r.verified_at is null and r.email > coalesce(p_after, '')
    and public.rent2buy_recovery_exclusion(r) is null
  order by r.email
  limit least(greatest(coalesce(p_limit, 1000), 1), 1000);
$$;

revoke all on function public.queue_rent2buy_outstanding_for_verification(),
  public.rent2buy_outstanding_verification_page(text, integer) from public, anon, authenticated;
grant execute on function public.queue_rent2buy_outstanding_for_verification(),
  public.rent2buy_outstanding_verification_page(text, integer) to service_role;
