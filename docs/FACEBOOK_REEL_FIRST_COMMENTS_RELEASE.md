# Facebook Reel first comments: release notes for independent review

Scope: Rent2Buy Vans and Van Finance Company Facebook Reels only. Instagram and Vansco are outside scope.
Publishing schedules, Buffer workflows and both Premium Reel engines are unchanged. This change only reads their records.

## What it does

After Buffer confirms a Reel was **published** (`marketing_daily_activity_events`, `source = buffer_publish`,
`metadata.buffer_status = sent`), the worker posts one comment from the brand's own Facebook Page:

| Brand | Comment |
| --- | --- |
| Rent2Buy | `Interested in this van? View full details, pricing and apply online: https://www.rent2buyvans.co.uk/van-pages/<slug>?utm_source=facebook&utm_medium=organic_social&utm_campaign=reel_first_comment&utm_content=rent2buy_<videoId>` |
| Van Finance Company | `View this van, explore finance options and apply online: https://www.vanfinancecompany.co.uk/vans/<reg>?utm_source=facebook&utm_medium=organic_social&utm_campaign=reel_first_comment&utm_content=vanfinance_<videoId>` |

The wording and links are identical to the approved pilot comments (tests assert this). Rent2Buy uses the stock row's own
`/van-pages/` page, never a legacy VFC link.

## How one run works (`/api/facebook-reel-comments`, cron `50 8-22/2 * * *` UTC)

1. **Queue.** Each Buffer-confirmed Reel becomes a task: one per Buffer post, and at most one per Page and Reel
   (`unique (page_id, video_id)`). Newly published Reels are always processed before historical recovery.
2. **Listing gate (free).** The vehicle's listing must return HTTP 200 with no redirect. Unknown vans return 404. A
   listing that is still unavailable on a second check is skipped. It is checked again right before posting.
3. **READ batch (1 Composio proxy call).** For each brand:
   - Fetch the Page token **by reference**, in an operation whose response is omitted.
   - Run `GET /me` with that token. This is the **identity gate**: a brand posts nothing unless `/me` returns its own
     Page ID in this same run.
   - Read the Page's recent Reels, matched to the task by owning Page, the caption's `REGISTRATION:`, and a creation time
     within 3 hours of Buffer's sent time.
   - Read the first five top-level comments, plus one more to detect a longer thread.
4. **Duplicate checks.**
   - An existing Page comment that links the same listing marks the Reel `already_commented`. Legacy `/van-finance/`
     and untracked links count, with tracking parameters ignored.
   - Any other Page link to the brand's site also blocks a second comment.
   - A thread longer than what was checked is held for review.
5. **WRITE batch (1 proxy call).** Only for brands verified in step 3:
   - The Page token by reference, then `/me` again.
   - Each comment, with `depends_on` the `/me` operation.
   - A read-back of the author, message and permalink.
   - Tasks are atomically claimed (`ready` → `writing`), at most 5 per brand per run.
6. **After the write.**
   - A wrong author on read-back marks the task `needs_review` and is critical in Agent Health. The comment is
     deleted immediately with the authoring Page's token (a third call).
   - A timeout or ambiguous write becomes `uncertain`. It is never retried blind: the next run reads the Reel's comments
     first and either confirms the comment (`posted`, reconciled) or requeues it.

## Credentials

- Server environment only. The Composio key is sent only as a request header and is never written to Supabase, logs or
  responses.
- **No Facebook token ever passes through the CRM or Composio's payload logs.** The free plan has no Zero Data
  Retention, so request and response payloads are stored. Page tokens are referenced by JSONPath inside Facebook's batch
  API.
- Facebook adds the token to every list's "next page" link. Lists are therefore always fetched with their response
  omitted, and items are read one at a time. This was found and fixed during development.
- Every request is refused if it contains a credential-like value. Every response is scanned: anything credential-like
  is discarded and Agent Health shows a security warning.
- The database tables store identifiers and outcomes only. Row-level security is on, and access is limited to
  `service_role`.

## Free-tier quota (Composio Hobby: 1,000 proxy executions a month, and it stops at its cap)

- Every attempted call is counted **before** it is made, including failed ones, over a rolling 31-day window.
- Hard caps:
  - 900 calls in 31 days (the environment can lower this, never raise it);
  - 40 a day;
  - 3 per run.
- Historical recovery pauses once 600 calls have been used. New Reels continue up to the cap.
- No work means no calls.
- Expected use: about 10 Reels per brand per day, with at most 2 calls per run and 8 runs a day, comes to about 16 calls
  a day, about **500 per 31 days**. Historical recovery adds roughly 10–30 calls once.

## Historical recovery

The first enabled run records an activation time. Reels Buffer confirmed from 12 hours before activation onwards count
as new. For each brand, the 30 most recent eligible Reels before that are queued as history.

- Retired listings are skipped, and the next older Reel takes their place, within a 60-day lookback.
- History runs only when the brand has no new work outstanding.
- History can be turned off with `FACEBOOK_REEL_COMMENTS_HISTORY=off`.
- The pilot comments are detected as already posted: the live read-only check confirmed the VFC one. They will not be
  duplicated.

## Agent Health Centre

New category **Reel first comments**:

- **Per brand:**
  - posted in the last 24 hours;
  - ready, waiting, retrying, needs-review and failed counts;
  - age of the oldest waiting new Reel;
  - history progress;
  - the latest identity result;
  - actionable errors (identity mismatch, wrong author, Reel not found, listing unavailable, crowded thread).
- **Composio free proxy allowance:** usage against the cap. Warning at 700, critical at the cap.
- **Credential guard warning,** if ever triggered.
- **Last run summary.**
- The scheduled worker heartbeat (`Facebook Reel first comments`), through the existing cron telemetry.
- If the migration is missing, a specific row says so.

## Deployment steps (owner or Jasmine)

1. Apply `supabase/migrations/20261208090000_facebook_reel_first_comments.sql` in Supabase. It is additive: three new
   tables and no changes to existing ones.
2. Add the **Production** environment variables in Vercel:
   - `COMPOSIO_API_KEY`: mark it Sensitive. Use the restricted proxy key the owner saved in
     `%LOCALAPPDATA%\composio-proxy-key.txt`.
   - `COMPOSIO_USER_ID` = `pg-test-7be10cb2-5b22-48af-903d-788436365025`. This is an identifier, not a secret.
   - `COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID` = `ca_1tA0pT0xvH55`. This is the connection authorised on 7 December with
     both Pages. Both identities were verified through it.
3. Merge and deploy. The worker stays **off** until enabled: Agent Health shows "Not enabled" and the cron records
   "disabled".
4. Optional dry run: call `GET /api/facebook-reel-comments?dryRun=1` with the CRM key. It lists the tasks a run would
   create and makes no Composio calls. CRM-key calls are always dry runs; only the cron can post.
5. Set `FACEBOOK_REEL_COMMENTS_ENABLED=true` (Production) and redeploy. The next scheduled run posts.
6. Check Agent Health after the first run. Then check one comment on each brand in the Reels viewer.

**Rollback:** remove `FACEBOOK_REEL_COMMENTS_ENABLED` (or set it to anything other than `true`) and redeploy, or promote
the previous deployment. The new tables can stay; nothing else reads them. Posted comments stay up unless they are
removed manually.

## Testing

- `tests/facebook-reel-comments.test.mjs`, 15 tests, added to `prebuild`. They run against a simulated Facebook Graph
  batch API and Composio proxy, and cover:
  - pilot-identical copy and URLs;
  - the identity gate blocking a mismatched brand, and pausing it for 6 hours;
  - existing and legacy company comments;
  - reconciliation after a timeout with no duplicate;
  - retired listings;
  - quota caps, history reserve, and disabled and dry runs;
  - 30-per-brand history through cursor paging;
  - wrong-author deletion;
  - the 50-operation limit;
  - no raw token in any request;
  - lists always omitted.
- The full `prebuild` test chain passes.
- **Live read-only validation on 8 December (1 proxy call),** using the production planner and client:
  - both Page identities confirmed;
  - Rent2Buy Reels 27–30 reached by cursor chaining, with registrations, owner and published state read;
  - the VFC pilot comment detected as `already_commented`;
  - no credential in the response.
- **Not exercised live:** the write path through this module. It uses the same operation pattern as the successful pilot
  writes on 7 December. The independent non-admin viewer check was waived by the owner.

## Known limits

- Comments arrive within about 2 hours of publication, which is the cron cadence chosen for the free allowance.
- Reels are matched by registration and time. A Reel that cannot be matched after three widening attempts is held for
  review, never guessed.
- Facebook may change list-page sizes. Deeper positions are reached by cursor chaining, so the logic does not depend on
  a page size above 25.
