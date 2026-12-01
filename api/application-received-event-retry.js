import {withCronHealth} from "../lib/cronHealthTelemetry.js";
import { timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { dispatchCrmEmailEvent } from '../lib/crmEmailEventOutbox.js';

function authorized(req) {
  const expected = Buffer.from(process.env.CRON_SECRET || '');
  const supplied = Buffer.from(String(req.headers?.authorization || '').replace(/^Bearer /, ''));
  return expected.length > 0 && expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false });
  if (!authorized(req)) return res.status(401).json({ ok: false });
  if (process.env.CRM_EMAIL_EVENT_RETRY_ENABLED !== 'true') return res.status(503).json({ ok: false });
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false }
    });
    const options = {
      endpoint: process.env.MAIN_CRM_APPLICATION_EMAIL_EVENT_URL || undefined,
      apiKey: process.env.MARKETING_CUSTOMER_DATABASE_API_KEY,
    };
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      const eventKey = typeof body?.event_key === 'string' ? body.event_key.trim() : '';
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
      if (!eventKey || eventKey.length > 500 || !reason || reason.length > 500) {
        return res.status(400).json({ ok: false, message: 'An event key and replay reason are required.' });
      }
      const queued = await supabase.rpc('marketing_retry_crm_email_event', { p_event_key: eventKey, p_reason: reason });
      if (queued.error) return res.status(503).json({ ok: false });
      if (!queued.data) return res.status(409).json({ ok: false, message: 'That event is not awaiting review.' });
      return res.status(202).json({ ok: true, status: 'queued' });
    }
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => dispatchCrmEmailEvent(supabase, options)));
    const errors = results.filter(result => result.status === 'rejected').length;
    const forwarded = results.filter(result => result.value?.forwarded).length;
    const retrying = results.filter(result => result.value && !result.value.forwarded).length;
    const cutoff = new Date(Date.now() - 30 * 60000).toISOString();
    const outstanding = await supabase.from('marketing_crm_email_event_outbox')
      .select('event_key', { head: true, count: 'exact' })
      .or(`status.eq.needs_review,and(status.eq.pending,created_at.lt.${cutoff})`);
    if (outstanding.error) return res.status(503).json({ ok: false });
    const attention = outstanding.count || 0;
    return res.status(errors ? 503 : attention ? 207 : 200)
      .json({ ok: errors === 0, forwarded, retrying, errors, attention });
  } catch {
    return res.status(503).json({ ok: false });
  }
}

export default withCronHealth("/api/application-received-event-retry", handler);
