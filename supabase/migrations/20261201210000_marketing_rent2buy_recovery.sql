-- Marketing CRM only. Recovery staging is never queried by the campaign worker.
create table public.marketing_rent2buy_recovery (
  email text primary key,
  finder_result_id uuid not null,
  company text not null,
  postcode text not null,
  first_name text not null default '',
  last_name text not null default '',
  phone_normalized text,
  trade_slug text not null,
  received_at timestamptz not null default now(),
  export_id uuid,
  verification text check (verification in ('deliverable','risky','undeliverable','unknown')),
  verification_status text,
  verified_at timestamptz,
  imported_at timestamptz,
  crm_contact_id uuid references public.marketing_contacts(id) on delete set null
);

create table public.marketing_rent2buy_recovery_digests (
  summary_day date primary key,
  covered_through timestamptz not null,
  new_contacts integer not null check (new_contacts > 0),
  provider_message_id text
);

alter table public.marketing_rent2buy_recovery enable row level security;
alter table public.marketing_rent2buy_recovery_digests enable row level security;
revoke all on public.marketing_rent2buy_recovery, public.marketing_rent2buy_recovery_digests from public, anon, authenticated;
grant select, insert, update on public.marketing_rent2buy_recovery, public.marketing_rent2buy_recovery_digests to service_role;

create function public.rent2buy_recovery_exclusion(candidate public.marketing_rent2buy_recovery)
returns text language sql stable set search_path = '' as $$
  select case
    when exists (select 1 from public.marketing_suppression_identities s where s.email_normalized = candidate.email)
      then 'suppressed'
    when exists (select 1 from public.marketing_contacts c
      where c.email_normalized = candidate.email or c.phone_normalized = candidate.phone_normalized
        or (candidate.postcode <> '' and (candidate.first_name <> '' or candidate.last_name <> '')
            and c.postcode = candidate.postcode and lower(c.first_name) = lower(candidate.first_name)
            and lower(c.last_name) = lower(candidate.last_name)))
      then 'duplicate'
  end;
$$;

create function public.export_rent2buy_recovery(p_previous boolean default false)
returns table (email text, batch_id uuid) language plpgsql set search_path = '' as $$
declare
  selected_batch uuid;
begin
  perform pg_advisory_xact_lock(612012031);
  if p_previous then
    select r.export_id into selected_batch from public.marketing_rent2buy_recovery r
    where r.export_id is not null and r.verified_at is null
      and public.rent2buy_recovery_exclusion(r) is null
    order by r.received_at, r.email limit 1;
  else
    selected_batch := gen_random_uuid();
    with candidates as (
      select r.email from public.marketing_rent2buy_recovery r
      where r.export_id is null and r.verified_at is null and public.rent2buy_recovery_exclusion(r) is null
      order by r.received_at, r.email limit 500
    )
    update public.marketing_rent2buy_recovery r set export_id = selected_batch
    from candidates c where c.email = r.email;
  end if;
  return query select r.email, r.export_id from public.marketing_rent2buy_recovery r
    where r.export_id = selected_batch and r.verified_at is null
      and public.rent2buy_recovery_exclusion(r) is null order by r.email;
end;
$$;

create function public.rent2buy_recovery_counts()
returns table (pending integer, verified integer, imported integer, ready integer)
language sql stable set search_path = '' as $$
  select count(*) filter (where verified_at is null and exclusion is null)::int,
    count(*) filter (where verification = 'deliverable')::int,
    count(*) filter (where imported_at is not null)::int,
    count(*) filter (where verification = 'deliverable' and imported_at is null and exclusion is null)::int
  from (select r.*, public.rent2buy_recovery_exclusion(r) as exclusion
        from public.marketing_rent2buy_recovery r) staged;
$$;

create function public.import_verified_rent2buy_recovery(p_expected integer)
returns integer language plpgsql set search_path = '' as $$
declare
  candidate public.marketing_rent2buy_recovery%rowtype;
  new_contact uuid;
  imported_count integer := 0;
begin
  perform pg_advisory_xact_lock(612012031);
  if p_expected is null or p_expected <= 0 or (select ready from public.rent2buy_recovery_counts()) <> p_expected then
    raise exception 'The eligible count changed. Refresh and confirm the current Rent2Buy audience.';
  end if;
  for candidate in
    select r.* from public.marketing_rent2buy_recovery r
    where r.verification = 'deliverable' and r.export_id is not null and r.imported_at is null
      and public.rent2buy_recovery_exclusion(r) is null
    order by r.email limit 500 for update
  loop
    if public.rent2buy_recovery_exclusion(candidate) is not null then continue; end if;
    new_contact := null;
    insert into public.marketing_contacts
      (customer_id, first_name, last_name, company, email, email_normalized, phone, phone_normalized,
       postcode, pipeline, source, sources, tags, marketing_status, lifecycle_status, email_ready)
    values
      (public.next_marketing_customer_id(), candidate.first_name, candidate.last_name, candidate.company,
       candidate.email, candidate.email, candidate.phone_normalized, candidate.phone_normalized,
       candidate.postcode, 'rent2buy', 'cleaned_import', array['cleaned_import','rent2buy_recovery'],
       array['email_ready','verified_cleaned_import','rent2buy_recovery'], 'active', 'active', true)
    on conflict do nothing returning id into new_contact;
    if new_contact is not null then
      update public.marketing_rent2buy_recovery set crm_contact_id = new_contact, imported_at = now()
      where email = candidate.email;
      imported_count := imported_count + 1;
    end if;
  end loop;
  return imported_count;
end;
$$;

revoke all on function public.rent2buy_recovery_exclusion(public.marketing_rent2buy_recovery),
  public.export_rent2buy_recovery(boolean), public.rent2buy_recovery_counts(), public.import_verified_rent2buy_recovery(integer)
  from public, anon, authenticated;
grant execute on function public.rent2buy_recovery_exclusion(public.marketing_rent2buy_recovery),
  public.export_rent2buy_recovery(boolean), public.rent2buy_recovery_counts(), public.import_verified_rent2buy_recovery(integer)
  to service_role;

create function public.record_rent2buy_recovery_results(p_outcomes jsonb)
returns integer language plpgsql set search_path = '' as $$
declare recorded integer;
begin
  perform pg_advisory_xact_lock(612012031);
  if exists (
    select 1 from jsonb_to_recordset(p_outcomes) o(email text, verification text, verification_status text)
    left join public.marketing_rent2buy_recovery r on r.email = o.email
    where r.export_id is null or (r.verified_at is not null and r.verification <> o.verification)
  ) then
    raise exception 'The file contains contacts outside the exported queue or conflicting verification results';
  end if;
  update public.marketing_rent2buy_recovery r
    set verification = o.verification, verification_status = o.verification_status, verified_at = now()
    from jsonb_to_recordset(p_outcomes) o(email text, verification text, verification_status text)
    where r.email = o.email and r.verified_at is null;
  get diagnostics recorded = row_count;
  return recorded;
end;
$$;

create function public.claim_rent2buy_recovery_digest(p_day date)
returns integer language plpgsql set search_path = '' as $$
declare
  boundary timestamptz;
  claimed integer;
  scan_through timestamptz := now();
begin
  perform pg_advisory_xact_lock(612012031);
  select coalesce(max(covered_through), '-infinity'::timestamptz) into boundary
    from public.marketing_rent2buy_recovery_digests;
  insert into public.marketing_rent2buy_recovery_digests(summary_day, covered_through, new_contacts)
  select p_day, scan_through, count(*)::integer from public.marketing_rent2buy_recovery r
    where r.received_at > boundary and r.received_at <= scan_through and r.verified_at is null
      and public.rent2buy_recovery_exclusion(r) is null
    having count(*) > 0
  on conflict do nothing returning new_contacts into claimed;
  return coalesce(claimed, 0);
end;
$$;
revoke all on function public.record_rent2buy_recovery_results(jsonb), public.claim_rent2buy_recovery_digest(date)
  from public, anon, authenticated;
grant execute on function public.record_rent2buy_recovery_results(jsonb), public.claim_rent2buy_recovery_digest(date)
  to service_role;
