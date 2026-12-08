-- Facebook Reel first comments (Rent2Buy and Van Finance Company). Additive only.
-- Stores identifiers and outcomes; never credentials, tokens or customer data.

create table if not exists public.facebook_reel_comment_tasks (
 id bigserial primary key,
 brand text not null check (brand in ('rent2buy','vanfinance')),
 page_id text not null,
 buffer_post_id text not null unique,
 activity_source_id text,
 registration text not null,
 sent_at timestamptz not null,
 origin text not null check (origin in ('new','history')),
 status text not null default 'pending' check (status in (
  'pending','resolved','ready','writing','uncertain',
  'posted','already_commented','skipped','needs_review','failed')),
 video_id text,
 video_permalink text,
 listing_url text,
 message text,
 attempts integer not null default 0,
 resolve_attempts integer not null default 0,
 next_attempt_at timestamptz not null default now(),
 lease_until timestamptz,
 comment_id text,
 canonical_comment_id text,
 comment_permalink text,
 author_id text,
 last_error text,
 last_error_kind text,
 correlation_id text,
 posted_at timestamptz,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 -- One first comment per Reel per Page, whatever Buffer record it came from.
 constraint facebook_reel_comment_tasks_page_video_key unique (page_id, video_id)
);
create index if not exists facebook_reel_comment_tasks_work_idx
 on public.facebook_reel_comment_tasks (status, next_attempt_at);
create index if not exists facebook_reel_comment_tasks_brand_sent_idx
 on public.facebook_reel_comment_tasks (brand, sent_at desc);

-- Every Composio proxy execution attempted, successful or not, for the free-tier hard cap.
create table if not exists public.facebook_reel_comment_proxy_calls (
 id bigserial primary key,
 called_at timestamptz not null default now(),
 run_id text not null,
 purpose text not null check (purpose in ('read','write','delete')),
 op_count integer not null,
 outcome text,
 http_status integer
);
create index if not exists facebook_reel_comment_proxy_calls_called_idx
 on public.facebook_reel_comment_proxy_calls (called_at desc);

-- Worker lock, per-brand identity results and history seeding marker.
create table if not exists public.facebook_reel_comment_state (
 key text primary key,
 value jsonb not null default '{}'::jsonb,
 lease_until timestamptz,
 updated_at timestamptz not null default now()
);

alter table public.facebook_reel_comment_tasks enable row level security;
alter table public.facebook_reel_comment_proxy_calls enable row level security;
alter table public.facebook_reel_comment_state enable row level security;
revoke all on public.facebook_reel_comment_tasks from public, anon, authenticated;
revoke all on public.facebook_reel_comment_proxy_calls from public, anon, authenticated;
revoke all on public.facebook_reel_comment_state from public, anon, authenticated;
grant select, insert, update on public.facebook_reel_comment_tasks to service_role;
grant select, insert on public.facebook_reel_comment_proxy_calls to service_role;
grant select, insert, update on public.facebook_reel_comment_state to service_role;
grant usage, select on sequence public.facebook_reel_comment_tasks_id_seq to service_role;
grant usage, select on sequence public.facebook_reel_comment_proxy_calls_id_seq to service_role;
