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

1. **Halt check.** If a write-time identity mismatch has ever been recorded, the run stops before any Composio call.
   See "Clearing a halt" below.
2. **Queue.** Each Buffer-confirmed Reel becomes a task: one per Buffer post, and at most one per Page and Reel
   (`unique (page_id, video_id)`). Newly published Reels are always processed before historical recovery.
3. **Vehicle gate (free). All three must hold:**
   - the van is an **active row in the brand's CRM stock table**: `rent_vehicles` for Rent2Buy (registration) or
     `facebook_adverts` for VFC (registration from the title). These are the same tables and active rules the
     publishing workers use;
   - it is **not reserved or sold** in DealerKit's latest status (`dealerkit_stock_state`, last 14 days, using the same
     projection as `/api/vfc-dealerkit-availability`);
   - its own listing page returns **HTTP 200** with no redirect.

   If a stock source can't be read, that brand is skipped for the run (fail closed). A van that is still unavailable
   on a second check is skipped. The whole gate is re-run on the current run's stock data right before posting.
4. **READ batch (1 Composio proxy call).** For each brand:
   - Fetch the Page token **by reference**, in an operation whose response is omitted.
   - Run `GET /me` with that token, compared in code with the expected Page ID. A brand posts nothing unless it matches
     in this same run.
   - Read the Page's recent Reels, matched by owning Page, the caption's `REGISTRATION:`, and a creation time within
     3 hours of Buffer's sent time.
   - Read the first five top-level comments of **every task that could be written this run**. This includes tasks left
     `ready` by an earlier run and tasks whose last write was ambiguous (`uncertain`). Nothing is ever posted on a
     check older than the current run.
5. **Comment reads fail closed.**
   - Facebook's list responses can't be returned (their paging links carry the token), so each position is read
     individually.
   - A thread counts as read only if the list succeeded, and every position is either a readable comment or Facebook's
     end-of-list answer: code 100, subcode 33, "Unsupported get request." with **no** object ID, as observed live.
   - Readable comments must all come before the end.
   - An unreadable comment (an error naming an object ID), a transient error, a missing result or a gap makes the read
     **incomplete**. The task is not posted and is retried on the next run. After 48 hours it is held for review. An
     incomplete read is never treated as an empty thread.
   **Follow-up check (same run).** The comment check for a new match is placed at the Reel's predicted position: the number of
   newer Buffer receipts already recorded in the CRM. Reels that are already live but whose receipts are not yet recorded
   push that prediction off. When a Reel is found elsewhere, its comments are read by video ID in a second read call in
   the same run, and then written. This only happens when the run can still afford the write within its 3-call cap.
   Before this, such a Reel waited a full extra cycle (8 December incident).
6. **Duplicate checks.**
   - An existing Page comment that links the same listing marks the Reel `already_commented`. Legacy `/van-finance/`
     and untracked links count, with tracking parameters ignored.
   - Any other Page link to the brand's site also blocks a second comment.
   - A thread longer than what was checked is held for review.
7. **WRITE batch (1 proxy call).** Only for brands verified in step 4, and only for tasks whose comment check passed
   in step 5 of this run. In order:
   - The Page token by reference, read from the expected Page's own `access_token` field.
   - `GET /me`.
   - **The Page-only gate:** `GET me/video_reels`, which depends on `/me`.
   - Each comment, which depends on the gate.
   - A read-back of the author, message and permalink.

   Tasks are atomically claimed (`ready` → `writing`), at most 5 per brand per run.

   Why the gate is needed (proven live on 8 December, read-only):
   - `depends_on` only checks that the parent request succeeded.
   - If a token reference comes back empty, for example because the Page's access was removed, Facebook does **not**
     fail the request. It silently runs it with the connection's **personal** user token, so a comment could be posted
     as the owner's personal profile.
   - A person has no `video_reels` edge, so the gate fails for the personal fallback (code 100), and Facebook aborts
     every comment that depends on it (code 960). Nothing is sent.
   - The token comes from the expected Page's own `access_token` field, so it can only be that Page's token or empty.
     Facebook returned no token, rather than another Page's, when asked across Pages.
   - Batch JSONPath filters (an in-batch ID comparison) are not supported by Facebook: tested live.
8. **After the write.**
   - If the write-batch `/me` is not the expected Page, or a read-back shows another author, the worker records a
     **halt**. Every later run stops before any call until an operator clears it. The brand's identity is also marked
     failed.
   - A comment under the wrong Page is deleted immediately with that Page's token (a third call).
   - A failed gate returns the comments to the queue unsent.
   - A timeout or ambiguous write becomes `uncertain`. It is never retried blind: the next run re-reads the Reel's
     comments under the fail-closed rules and either confirms the comment (`posted`, reconciled) or requeues it after
     that fresh check.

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
  - actionable errors:
    - identity mismatch;
    - wrong author;
    - Reel not found;
    - vehicle not in active stock, reserved or sold;
    - listing unavailable;
    - incomplete comment read;
    - crowded thread.
- **Halt (critical):** shown when a write-time identity mismatch or a wrong author has stopped the worker. See
  "Clearing a halt".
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
   - `COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID` = the **new** connection created in "Revoking the exposed Page tokens
     and reconnecting both Pages". Do not use `ca_1tA0pT0xvH55`: its tokens are to be revoked. Before setting it, check
     it with `scripts/verify-reel-comment-connection.mjs`.
3. Merge and deploy. The worker stays **off** until enabled: Agent Health shows "Not enabled" and the cron records
   "disabled".
4. Optional dry run: call `GET /api/facebook-reel-comments?dryRun=1` with the CRM key. It lists the tasks a run would
   create and makes no Composio calls. CRM-key calls are always dry runs; only the cron can post.
5. Set `FACEBOOK_REEL_COMMENTS_ENABLED=true` (Production) and redeploy. The next scheduled run posts.
6. Check Agent Health after the first run. Then check one comment on each brand in the Reels viewer.

**Rollback:** remove `FACEBOOK_REEL_COMMENTS_ENABLED` (or set it to anything other than `true`) and redeploy, or promote
the previous deployment. The new tables can stay; nothing else reads them. Posted comments stay up unless they are
removed manually.

## Clearing a halt

A halt means that a comment was, or could have been, written as someone other than the expected Page. When it happens:

- Agent Health shows the critical row **"Reel first comments HALTED"**.
- Every run stops before calling Composio.
- Nothing clears it automatically.

To clear it:

1. Read the halt reason in Agent Health, or in `facebook_reel_comment_state` where `key = 'halt'`.
2. Check the Reels named in the run summary on both Pages, and remove any comment that is not from the Page.
3. Run `node scripts/verify-reel-comment-connection.mjs` with the production connection. Both brands must report
   `PASS`. If either fails, reconnect it first (see the next section).
4. In the Supabase SQL editor, run:
   `delete from public.facebook_reel_comment_state where key = 'halt';`
   You can also run `delete from public.facebook_reel_comment_state where key like 'identity:%';` so that the next run
   re-verifies both identities from scratch.
5. Tasks returned to `ready` are posted on the next run, after a fresh identity check and a fresh comment check.

## Revoking the exposed Page tokens and reconnecting both Pages

**Background.** On 7 December, during development, one read-only probe returned an unomitted Reels list. Facebook put
the Page token in that list's "next page" link, so a Page token for each brand is stored in that request's log in
Composio. Composio's free plan has no Zero Data Retention. No token reached the CRM, GitHub or Vercel. The code now omits
every list response, and it refuses to send or keep any value that looks like a credential.

A Page token issued through an app stays valid until the Facebook user who authorised that app removes it, changes their
password, or loses their role on the Page. Deleting the Composio connection on its own does **not** reliably revoke
tokens that were already issued. Removing the app on Facebook does.

**Before you start:**
- The worker is still disabled (`FACEBOOK_REEL_COMMENTS_ENABLED` is not `true`). Keep it disabled until step 6.
- Removing Composio's Facebook app revokes **every** token that app issued to that Facebook account. That includes the
  older Rent2Buy connection `ca_N3dEabHHd4GO`, if the same account authorised it. Check whether anything still uses that
  connection, and plan to re-authorise it in step 4 if it does.
- Buffer, Meta Business Suite and every other app connected to the Pages are unaffected.
- The whole procedure uses about 3 Composio proxy calls and costs nothing.

**Owner steps.** Claude never handles, pastes or reads the tokens.

1. **Revoke.** Signed in to Facebook as the account that connected Composio, open **Settings & privacy → Settings →
   Business integrations**. Personal-profile apps are under **Apps and websites**. Select the Composio app, choose
   **Remove**, and leave **"delete posts, videos or events"** unticked so the pilot comments stay. This invalidates the
   user token and every Page token derived from it, for both Pages.
2. **Check the old connection is dead.** On a trusted machine, run the read-only check against the **old** connection
   (1 proxy call):

   ```
   COMPOSIO_API_KEY=… COMPOSIO_USER_ID=pg-test-7be10cb2-5b22-48af-903d-788436365025 \
   COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID=ca_1tA0pT0xvH55 node scripts/verify-reel-comment-connection.mjs
   ```

   Expected result: `FAIL` for both brands, or a single `FAIL - auth/…` line. The cause is usually Facebook error code
   190, or Composio marking the connection expired. Exit code 1. A `PASS` means the revocation did not take effect:
   stop here and repeat step 1.
3. **Reconnect.** In Composio (project `vanfinancecompany_workspace_first_project`, Facebook auth config
   `ac_Jlal29Xy-r-X`, same user ID), create a new Facebook connection. In Facebook's dialog:
   - select **both** Pages: Van Finance Company and Rent2Buy Vans;
   - keep the permissions `pages_show_list`, `pages_read_engagement` and `pages_manage_engagement`.

   Note the new `ca_…` ID. It is an identifier, not a secret.
4. **Check the new connection.** Run the same command with the **new** ID (1 proxy call). Expected result: `PASS` for
   both brands, each "authenticated as" its own Page ID (Rent2Buy `344621956647239`, VFC `341614249262601`), with the
   Page-only gate passed. Exit code 0. Re-authorise the older Rent2Buy connection here as well, if the check under "Before you
   start" showed it is still used.
5. **Confirm the exposed tokens themselves are invalid.** Do this after reconnecting, so a new authorisation cannot have
   revived anything. Open the request log entry of the 7 December probe in Composio, copy the token from it, and paste it
   into Meta's **Access Token Debugger** (developers.facebook.com/tools/debug/accesstoken). Do the same for each brand.
   - Expected result: *"Error validating access token"*, and **Valid: False**.
   - If either token still shows as valid, the Facebook password change below is the fallback. It also disconnects
     Buffer, which must then be reconnected.
   - Afterwards, delete those log entries in Composio if the plan allows it, and clear the clipboard.
6. **Tidy up and switch over.**
   - Delete the old connection `ca_1tA0pT0xvH55` in Composio. It is already dead after step 1.
   - Jasmine sets `COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID` in Vercel Production to the new ID and redeploys.
   - If the worker had been enabled, clear any halt and `identity:%` state as described in "Clearing a halt".

Facebook password change (last resort): this revokes every token on the account for **all** apps, including Buffer.
Use it only if step 5 shows a token still valid.

## Testing

`tests/facebook-reel-comments.test.mjs` holds **24 tests** and is part of `prebuild`.

The simulated Facebook batch API copies the behaviour seen live:
- an empty token falls back to the personal profile;
- a Page asked for another Page's token gets no token;
- comments can be unreadable;
- dependent operations abort with code 960;
- end of list is signalled by code 100 / subcode 33;
- `me/video_reels` exists for Pages only;
- lists page with cursors.

The tests cover:

- pilot-identical copy and URLs, the identity gate, existing and legacy company comments, retired listings, quota caps,
  history reserve, disabled and dry runs, 30-per-brand history, wrong-author deletion, the 50-operation limit, and no
  raw token in any request, with lists always omitted;
- **review finding 1:**
  - the comment-thread reader returns *incomplete* for an unreadable comment, a transient error, a missing result, an
    unomitted list or a gap;
  - an unreadable company comment blocks posting, and the Reel is detected once it becomes readable;
- **review finding 2:**
  - a stale `ready` task left by the daily cap is re-checked, and a manual comment added since prevents a post;
  - a write lost in transit is re-checked before any retry, and posted exactly once;
- **review finding 3:**
  - a van missing from active stock is skipped without any Facebook call, and so is a reserved van;
  - a stock read failure fails closed;
  - a van sold after its task became ready is not posted;
  - `stockAvailability` is checked against both brands' stock tables and DealerKit status;
- **review finding 4:**
  - the hazard itself: without the gate, a lost token would post as the personal profile;
  - with the gate, a token lost at write time posts nothing, the task returns to `ready`, and the run halts;
  - a write-time identity mismatch halts with no further calls;
  - the halt is shown in Agent Health.

The tests pass together with the related Agent Health, Buffer publish-status and premium-Reels suites: 64 tests.

**Live, read-only checks on 8 December (a few proxy calls in total, no writes):**
- Both Page identities were confirmed.
- Rent2Buy Reels 27–30 were reached by cursor chaining.
- The VFC pilot comment was detected.
- The empty-token fallback to the personal profile was proven.
- `me/video_reels` succeeds for a Page token and fails for the personal profile, and the dependent operation is aborted
  (code 960).
- The end-of-list signature was recorded.

**Not exercised live:** the write path through this module. It uses the same operation pattern as the successful pilot
writes on 7 December. The independent non-admin viewer check was waived by the owner.

## Known limits

- Comments depend on Buffer publication receipts. When the Buffer monitoring reserve defers reconciliation (shared Buffer
  24-hour request budget, 175-request reserve), comments are delayed until the next receipt. This happened on 8 December,
  with a delay of 45–55 minutes.

- Comments arrive within about 2 hours of publication, which is the cron cadence chosen for the free allowance.
- Reels are matched by registration and time. A Reel that cannot be matched after three widening attempts is held for
  review, never guessed.
- Facebook may change list-page sizes. Deeper positions are reached by cursor chaining, so the logic does not depend on
  a page size above 25.
- The write-batch gate rejects the personal-profile fallback. Facebook batches cannot compare one Page ID with another
  inside the batch: JSONPath filters are unsupported. A different-Page token is therefore prevented by how the token is
  obtained (only the expected Page's own `access_token` field is read), checked by `/me` in the read and write batches
  and by the author read-back, and stopped by the global halt.
