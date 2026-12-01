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
  status text not null default 'pending' check (status in
    ('pending','blank','malformed','duplicate','parse_error','company_no_fit',
     'company_pass','title_no_fit','title_pass','personal','mismatch','qualified')),
  original jsonb not null default '{}',
  cleaned jsonb,
  primary key (campaign_id, line)
);

create index if not exists leads_by_status on leads(campaign_id, status, line);
alter table leads add column if not exists parse_message text;

create table if not exists fit_cache (
  campaign_id uuid not null references campaigns(id) on delete cascade,
  stage text not null check (stage in ('company','title')),
  digest text not null,
  verdict text not null check (verdict in ('fit','no_fit')),
  primary key (campaign_id, stage, digest)
);
