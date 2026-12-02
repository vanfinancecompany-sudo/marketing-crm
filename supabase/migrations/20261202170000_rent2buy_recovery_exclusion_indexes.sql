-- The duplicate check in rent2buy_recovery_exclusion combined email, phone and
-- name+postcode in one OR, and the phone comparison could not use the partial
-- unique index, so every candidate scanned marketing_contacts. Recovery status,
-- download and the 08:21 summary exceeded the 8 s API statement timeout (57014).
-- Each test is now its own indexable EXISTS. Results are unchanged: no contact
-- has an empty phone, and empty phones never identified a duplicate.
-- Applied to production on 2 Dec 2026: identical per-row results, counts 12.5 s -> 92 ms.
create or replace function public.rent2buy_recovery_exclusion(candidate public.marketing_rent2buy_recovery)
returns text language sql stable set search_path = '' as $$
  select case
    when exists (select 1 from public.marketing_suppression_identities s where s.email_normalized = candidate.email) then 'suppressed'
    when exists (select 1 from public.marketing_contacts c where c.email_normalized = candidate.email)
      or exists (select 1 from public.marketing_contacts c
        where c.phone_normalized = candidate.phone_normalized and c.phone_normalized <> '')
      or (candidate.postcode <> '' and (candidate.first_name <> '' or candidate.last_name <> '')
          and exists (select 1 from public.marketing_contacts c
            where c.postcode = candidate.postcode and lower(c.first_name) = lower(candidate.first_name)
              and lower(c.last_name) = lower(candidate.last_name)))
      then 'duplicate'
  end;
$$;
