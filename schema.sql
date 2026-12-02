create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  owner text not null,
  name text not null,
  created_at timestamptz not null default now(),
  status text not null default 'preparing' check (status in
    ('preparing','review','company','title','finalizing','paused','complete','failed')),
  company_prompt text not null default '',
  title_prompt text not null default '',
  csv_name text not null default '',
  pdf_name text not null default '',
  icp_text text not null default '',
  headers text[] not null default '{}',
  error text not null default '',
  resume_stage text check (resume_stage in ('preparing','company','title','finalizing'))
);

create index if not exists campaigns_by_owner on campaigns(owner, created_at desc);
create table if not exists model_cache (
  owner text not null,
  digest text not null,
  result jsonb not null,
  primary key (owner, digest)
);
alter table campaigns add column if not exists retry_at timestamptz;
alter table campaigns add column if not exists rules jsonb;
alter table campaigns add column if not exists token_budget integer check(token_budget >= 0);

-- Metering commits independently while the scoring transaction locks campaigns.
-- Avoid a foreign key to that locked row on the dispatch path.
create table if not exists campaign_token_balance (
  campaign_id uuid primary key,
  accounted bigint not null check(accounted >= 0)
);
create table if not exists model_requests (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null,
  owner text not null,
  stage text not null,
  model text not null,
  started_at timestamptz not null default now(),
  outcome text not null default 'reserved',
  estimated_input integer not null,
  reserved_output integer not null,
  input_tokens bigint,
  output_tokens bigint,
  total_tokens bigint,
  reasoning_tokens bigint,
  accounted bigint not null,
  retry boolean not null,
  latency_ms integer
);
create index if not exists model_requests_campaign on model_requests(owner, campaign_id, stage, model);
create table if not exists campaign_scoring_work (
  campaign_id uuid not null references campaigns(id) on delete cascade,
  stage text not null,
  cache_hits bigint not null,
  local_decisions bigint not null,
  deduplicated_inputs bigint not null,
  ai_evaluations bigint not null,
  primary key(campaign_id,stage)
);

alter table campaign_scoring_work add column if not exists extracted_facts bigint not null default 0;
alter table campaign_scoring_work add column if not exists semantic_fallback bigint not null default 0;

create table if not exists upload_parts (
  owner text not null,
  upload_id uuid not null,
  kind text not null check (kind in ('csv','pdf')),
  part int not null,
  bytes bytea not null,
  created_at timestamptz not null default now(),
  primary key(owner,upload_id,kind,part)
);
create index if not exists upload_parts_expiry on upload_parts(created_at);

create table if not exists leads (
  campaign_id uuid not null references campaigns(id) on delete cascade,
  line integer not null,
  email text not null default '',
  first_name text not null default '',
  company text not null default '',
  title text not null default '',
  company_fit text check (company_fit in ('fit','no_fit')),
  title_fit text check (title_fit in ('fit','no_fit')),
  status text not null default 'pending' constraint leads_status_check_v2 check (status in
    ('pending','blank','malformed','duplicate','parse_error','company_no_fit',
     'company_pass','company_uncertain','title_no_fit','title_pass','title_uncertain','personal','mismatch','qualified')),
  original jsonb not null default '{}',
  cleaned jsonb,
  primary key (campaign_id, line)
);

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='leads'::regclass and conname='leads_status_check_v2') then
    alter table leads add constraint leads_status_check_v2 check (status in
      ('pending','blank','malformed','duplicate','parse_error','company_no_fit','company_pass',
       'company_uncertain','title_no_fit','title_pass','title_uncertain','personal','mismatch','qualified'));
    alter table leads drop constraint if exists leads_status_check;
  end if;
end
$$;

create index if not exists leads_by_status on leads(campaign_id, status, line);
alter table leads add column if not exists parse_message text;

create table if not exists fit_cache (
  campaign_id uuid not null references campaigns(id) on delete cascade,
  stage text not null check (stage in ('company','title')),
  digest text not null,
  verdict text not null check (verdict in ('fit','no_fit')),
  primary key (campaign_id, stage, digest)
);
