-- The email delivery health checks (agent-health, system-health) look up the latest
-- production recipient by status within the last day, ordered by last_event_at. No index
-- covered send_type + status + last_event_at, so the "delivered" probe ran a parallel
-- sequential scan of the whole recipient table (160 MB): ~50 ms warm, up to 7.9 s under
-- load, contributing to the 3 Dec 08:40 statement timeouts on marketing_email_send_recipients.
-- Additive index only; no data or behaviour changes. 131,912 rows, so the build is brief.
create index if not exists marketing_email_send_recipients_type_status_event_idx
  on public.marketing_email_send_recipients (send_type, status, last_event_at desc);
