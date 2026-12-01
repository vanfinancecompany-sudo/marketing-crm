alter table public.marketing_imports
  add column if not exists processing_token uuid,
  add column if not exists processing_until timestamptz,
  add column if not exists last_progress_at timestamptz;

create unique index if not exists marketing_imports_unfinished_fingerprint
  on public.marketing_imports ((metadata ->> 'import_fingerprint'))
  where (metadata ->> 'workflow_version') = '2'
    and status in ('pending', 'processing', 'partially_failed', 'failed');

create table if not exists public.marketing_import_row_receipts (
  import_id uuid not null references public.marketing_imports(id) on delete cascade,
  batch_index integer not null check (batch_index >= 0),
  row_index integer not null check (row_index >= 0),
  outcome jsonb not null,
  primary key (import_id, batch_index, row_index)
);
alter table public.marketing_import_row_receipts enable row level security;
revoke all on public.marketing_import_row_receipts from anon, authenticated;
grant select on public.marketing_import_row_receipts to service_role;

-- A contact change, its report rows and the replay receipt commit together.
create or replace function public.marketing_apply_import_row(
  p_import uuid, p_token uuid, p_batch integer, p_position integer,
  p_source_row integer, p_raw jsonb, p_result jsonb, p_count_key text,
  p_possible jsonb, p_contact jsonb, p_existing uuid, p_expected_updated_at timestamptz
) returns jsonb
language plpgsql
set search_path = public, pg_catalog
as $$
declare
  job public.marketing_imports%rowtype;
  proposed public.marketing_contacts%rowtype;
  saved public.marketing_contacts%rowtype;
  prior jsonb;
begin
  select * into job from public.marketing_imports where id = p_import for update;
  if not found or job.status <> 'processing'
    or job.processing_token is distinct from p_token
    or job.processing_until is null or job.processing_until <= clock_timestamp()
    or job.metadata->>'active_batch' is distinct from p_batch::text then
    raise exception 'Import batch lease expired. Resume from the last saved row.';
  end if;

  select outcome into prior from public.marketing_import_row_receipts
    where import_id = p_import and batch_index = p_batch and row_index = p_position;
  if found then return prior; end if;

  if p_contact is not null then
    proposed := jsonb_populate_record(null::public.marketing_contacts, p_contact);
    if p_existing is null then
      insert into public.marketing_contacts (
        customer_id, first_name, last_name, company, email, email_normalized, phone,
        phone_normalized, postcode, pipeline, source, sources, tags, notes,
        marketing_status, lifecycle_status, lifecycle_changed_at, email_ready, sms_ready, facebook_ready
      ) values (
        public.next_marketing_customer_id(), proposed.first_name, proposed.last_name,
        proposed.company, proposed.email, proposed.email_normalized, proposed.phone,
        proposed.phone_normalized, proposed.postcode, proposed.pipeline, proposed.source,
        proposed.sources, proposed.tags, proposed.notes, proposed.marketing_status,
        proposed.lifecycle_status, proposed.lifecycle_changed_at, proposed.email_ready,
        proposed.sms_ready, proposed.facebook_ready
      ) returning * into saved;
    else
      update public.marketing_contacts set
        first_name = proposed.first_name, last_name = proposed.last_name, company = proposed.company,
        email = proposed.email, email_normalized = proposed.email_normalized, phone = proposed.phone,
        phone_normalized = proposed.phone_normalized, postcode = proposed.postcode, pipeline = proposed.pipeline,
        source = proposed.source, sources = proposed.sources, tags = proposed.tags, notes = proposed.notes,
        marketing_status = proposed.marketing_status, lifecycle_status = proposed.lifecycle_status,
        lifecycle_changed_at = proposed.lifecycle_changed_at, email_ready = proposed.email_ready,
        sms_ready = proposed.sms_ready, facebook_ready = proposed.facebook_ready,
        duplicate_count = proposed.duplicate_count, last_seen_at = proposed.last_seen_at
      where id = p_existing and updated_at is not distinct from p_expected_updated_at
        and lifecycle_status in ('archived', 'awaiting_verification')
      returning * into saved;
      if not found then
        raise exception 'Contact changed during import. Resume to evaluate its current status.';
      end if;
      insert into public.marketing_merge_log (
        primary_contact_id, merge_reason, matched_on, merged_snapshot
      ) values (
        saved.id, 'Cleaned import ' || (p_result->>'result') || ' by normalised email',
        'email', jsonb_build_object('import_id', p_import, 'batch_key',
          (job.metadata->>'import_fingerprint') || ':batch:' || p_batch,
          'source_row', p_source_row, 'verification_source', 'cleaned_import', 'incoming', p_raw)
      );
    end if;
    p_result := p_result || jsonb_build_object('existing_customer_id', saved.customer_id);
  end if;

  if p_possible is not null then
    insert into public.marketing_import_rows (import_id, source_row, customer_id, status, rejection_reason, raw_data)
    values (p_import, p_source_row, nullif(p_possible->>'existing_customer_id', ''),
      p_possible->>'result', p_possible->>'reason', p_raw || jsonb_build_object('_import_result', p_possible));
  end if;
  insert into public.marketing_import_rows (import_id, source_row, customer_id, status, rejection_reason, raw_data)
  values (p_import, p_source_row, nullif(p_result->>'existing_customer_id', ''),
    p_result->>'result', p_result->>'reason', p_raw || jsonb_build_object('_import_result', p_result));

  prior := jsonb_build_object('count_key', p_count_key, 'possible_duplicate', p_possible is not null);
  insert into public.marketing_import_row_receipts (import_id, batch_index, row_index, outcome)
  values (p_import, p_batch, p_position, prior);
  return prior;
end;
$$;
revoke all on function public.marketing_apply_import_row(uuid, uuid, integer, integer, integer, jsonb, jsonb, text, jsonb, jsonb, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.marketing_apply_import_row(uuid, uuid, integer, integer, integer, jsonb, jsonb, text, jsonb, jsonb, uuid, timestamptz) to service_role;
