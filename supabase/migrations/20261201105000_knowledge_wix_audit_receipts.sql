alter table public.knowledge_articles
  add column if not exists wix_audit_pending jsonb;

create unique index if not exists knowledge_editorial_events_wix_receipt
  on public.knowledge_editorial_events ((details->>'event_key'))
  where details->>'event_key' is not null;
