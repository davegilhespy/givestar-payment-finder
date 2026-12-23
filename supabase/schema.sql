-- givestar payment finder: database schema (pilot)
-- Run once in the Supabase SQL editor of a NEW project in eu-west-1.
-- The browser never reads these tables. Only the Netlify functions do.

begin;

create table app_users (
  email text primary key check (email = lower(email)),
  role  text not null check (role in ('viewer','checker','approver','admin')),
  created_at timestamptz not null default now()
);

create table settings (
  key text primary key,
  value jsonb not null,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into settings(key, value) values
  ('crawl_paused', 'false'),
  ('allow_link_payments', 'false');   -- compliance must decide before links can be approved

create table payout_runs (
  id uuid primary key default gen_random_uuid(),
  file_name text not null,
  file_sha256 text not null unique,
  uploaded_by text not null,
  created_at timestamptz not null default now()
);

create table register_entries (
  regulator text not null check (regulator in ('CCEW','OSCR','CCNI')),
  number text not null,
  suffix int not null default 0,
  name text not null,
  other_names text[] not null default '{}',
  registered boolean not null,
  status_text text,
  website text, email text, phone text,
  income numeric,
  loaded_at timestamptz not null default now(),
  primary key (regulator, number, suffix)
);
create table register_loads (
  regulator text primary key check (regulator in ('CCEW','OSCR','CCNI')),
  state text not null check (state in ('running','done','failed')),
  rows_kept int, detail text,
  updated_at timestamptz not null default now()
);

create table payees (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references payout_runs(id) on delete cascade,
  line_no int not null,
  name text not null,
  number_supplied text not null,
  number text, suffix int not null default 0,
  body text not null check (body in ('CCEW','OSCR','CCNI','irish_charity','company_or_mutual','casc','overseas','unknown')),
  kyc_done boolean not null,
  payout_method text,
  amount numeric(14,2) not null,
  currency text not null,
  unlabelled_values text,
  intake text not null check (intake in
    ('ready','test_row','marked_do_not_use','nothing_to_pay','number_invalid','not_on_uk_charity_register')),
  flags text[] not null default '{}',
  match text not null default 'not_checked' check (match in
    ('not_checked','matched','name_mismatch','removed','not_found','confirmed_by_person')),
  match_note text,
  register_name text,
  website text,
  website_source text check (website_source in ('register','search')),
  crawl text not null default 'not_queued' check (crawl in ('not_queued','queued','running','done','failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz,
  locked_at timestamptz,
  outcome text check (outcome in
    ('bank_details','own_site_link','third_party_link','nothing_found','no_website','site_unreachable','site_blocked','site_needs_browser')),
  crawl_log jsonb not null default '[]',
  last_error text,
  finished_at timestamptz,
  unique (run_id, line_no)
);
create index on payees (crawl, amount desc);
create index on payees (run_id, amount desc);
create index on payees (body, number, suffix);

create table findings (
  id uuid primary key default gen_random_uuid(),
  payee_id uuid not null references payees(id) on delete cascade,
  kind text not null check (kind in ('bank','own_link','third_party')),
  provider text,
  sort_code text check (sort_code ~ '^[0-9]{6}$'),
  account_number text check (account_number ~ '^[0-9]{8}$'),
  account_name text,
  link_url text,
  source_url text not null,
  evidence text not null,
  page_sha256 text not null,
  found_at timestamptz not null default now(),
  confidence int not null check (confidence between 0 and 100),
  flags text[] not null default '{}',
  status text not null default 'candidate' check (status in ('candidate','checked','approved','rejected')),
  cop_result text check (cop_result in ('match','close_match','no_match','unavailable')),
  confirmed_with_charity boolean not null default false,
  check_note text,
  checked_by text, checked_at timestamptz,
  approved_by text, approved_at timestamptz,
  rejected_by text, rejected_at timestamptz,
  check ((kind = 'bank') = (sort_code is not null and account_number is not null)),
  check (kind = 'bank' or link_url is not null)
);
create index on findings (payee_id);
create unique index one_approved_per_payee on findings (payee_id) where status = 'approved';

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  who text not null,
  action text not null,
  run_id uuid, payee_id uuid, finding_id uuid,
  detail jsonb not null default '{}'
);
create index on audit_log (payee_id);

create function refuse_change() returns trigger language plpgsql as $$
begin raise exception 'The audit log cannot be changed'; end $$;
create trigger audit_is_append_only before update or delete on audit_log
  for each row execute function refuse_change();

-- Hands out work, largest amount first. Safe with several workers at once.
-- A job locked for over 10 minutes is treated as abandoned and handed out again.
create function claim_payees(how_many int) returns setof payees language sql as $$
  update payees p set crawl = 'running', locked_at = now(), attempts = attempts + 1
  where p.id in (
    select id from payees
    where (crawl = 'queued' and (next_attempt_at is null or next_attempt_at <= now()))
       or (crawl = 'running' and locked_at < now() - interval '10 minutes' and attempts < 3)
    order by amount desc, id
    limit how_many for update skip locked)
  returning p.*;
$$;

create function check_finding(f_id uuid, who_by text, cop text, confirmed boolean, note text)
returns void language plpgsql as $$
declare f findings;
begin
  select * into f from findings where id = f_id for update;
  if not found then raise exception 'Finding not found'; end if;
  if f.status not in ('candidate','checked') then raise exception 'This finding is already %', f.status; end if;
  if f.kind = 'bank' and cop is null then raise exception 'Record the Confirmation of Payee result first'; end if;
  if coalesce(trim(note),'') = '' then raise exception 'Add a note saying what you checked and who you spoke to'; end if;
  update findings set status='checked', cop_result = case when f.kind='bank' then cop end,
    confirmed_with_charity = coalesce(confirmed,false), check_note = note, checked_by = who_by, checked_at = now() where id = f_id;
  insert into audit_log(who, action, payee_id, finding_id, detail)
    values (who_by, 'finding_checked', f.payee_id, f_id, jsonb_build_object('cop', cop, 'confirmed_with_charity', confirmed, 'note', note));
end $$;

create function approve_finding(f_id uuid, who_by text) returns void language plpgsql as $$
declare f findings; p payees;
begin
  select * into f from findings where id = f_id for update;
  if not found then raise exception 'Finding not found'; end if;
  select * into p from payees where id = f.payee_id for update;
  if f.status <> 'checked' then raise exception 'A first person must check this before it can be approved'; end if;
  if f.checked_by = who_by then raise exception 'A different person must approve what you checked'; end if;
  if p.intake <> 'ready' or p.match not in ('matched','confirmed_by_person') then
    raise exception 'The charity must be matched to the register first'; end if;
  if not f.confirmed_with_charity then raise exception 'The details must be confirmed with the charity first'; end if;
  if f.kind = 'bank' and f.cop_result not in ('match','close_match') then
    raise exception 'Confirmation of Payee did not match, so this cannot be approved'; end if;
  if f.kind <> 'bank' and (select value from settings where key='allow_link_payments') <> 'true'::jsonb then
    raise exception 'Paying by link is switched off until compliance agrees it'; end if;
  if exists (select 1 from findings where payee_id = p.id and status='approved') then
    raise exception 'This charity already has an approved way to pay'; end if;
  update findings set status='approved', approved_by=who_by, approved_at=now() where id=f_id;
  insert into audit_log(who, action, payee_id, finding_id) values (who_by, 'finding_approved', p.id, f_id);
end $$;

-- Row level security on, with no policies: the public API can read nothing.
alter table app_users enable row level security;
alter table settings enable row level security;
alter table payout_runs enable row level security;
alter table register_entries enable row level security;
alter table register_loads enable row level security;
alter table payees enable row level security;
alter table findings enable row level security;
alter table audit_log enable row level security;
revoke execute on function claim_payees(int) from public;
revoke execute on function check_finding(uuid,text,text,boolean,text) from public;
revoke execute on function approve_finding(uuid,text) from public;
do $$ begin      -- Supabase also grants its two public roles directly, so take that away as well
  if exists (select 1 from pg_roles where rolname='anon') then
    revoke all on all tables in schema public from anon, authenticated;
    revoke execute on all functions in schema public from anon, authenticated;
  end if;
end $$;

commit;

-- NEXT: add your people by running this with real addresses (each also needs a login, see README):
--   insert into app_users(email, role) values
--     ('first.person@your-domain', 'admin'),
--     ('second.person@your-domain', 'checker');
