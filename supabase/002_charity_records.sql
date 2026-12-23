-- givestar payment finder: stored charity records, statement uploads and the verified flag
-- Run once, after schema.sql. It adds tables and columns. It deletes nothing.

begin;

-- One permanent record per charity. It outlives each month's list.
create table charities (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  name_keys text[] not null default '{}',             -- every name seen for it, tidied for matching
  regulator text check (regulator in ('CCEW','OSCR','CCNI')),
  number text, suffix int not null default 0,         -- empty until known: statements do not carry the number yet
  number_from text check (number_from in ('payout_list','statement','register_name','person')),
  match_confirmed boolean not null default false,
  kyc_done boolean not null default false,
  bank_verified_at timestamptz,                       -- last payment by bank transfer seen on a statement
  web_verified_at timestamptz,                        -- last payment through a web page seen on a statement
  last_paid_at timestamptz, last_ref text,
  times_paid int not null default 0,
  flag_removed_at timestamptz, flag_removed_note text,
  created_at timestamptz not null default now(),
  check ((regulator is null) = (number is null))
);
create unique index one_record_per_number on charities (regulator, number, suffix) where number is not null;
create index on charities using gin (name_keys);

-- The stored details used to pay it. Nothing is overwritten: an old route is retired.
create table charity_routes (
  id uuid primary key default gen_random_uuid(),
  charity_id uuid not null references charities(id),
  kind text not null check (kind in ('bank','own_link','third_party')),
  provider text,
  sort_code text check (sort_code ~ '^[0-9]{6}$'),
  account_number text check (account_number ~ '^[0-9]{8}$'),
  account_name text, link_url text, source_url text,
  origin text not null check (origin in ('approved_finding','only_link_on_file','person')),
  status text not null check (status in ('proposed','active','retired')),
  note text,
  batch uuid,                                         -- set when it came from an imported file
  added_by text not null, added_at timestamptz not null default now(),
  approved_by text, approved_at timestamptz,
  check ((kind = 'bank') = (sort_code is not null and account_number is not null)),
  check (kind = 'bank' or link_url ~* '^https?://'),
  check (kind <> 'bank' or status <> 'active' or approved_by is distinct from added_by)
);
create index on charity_routes (charity_id);
create unique index one_active_bank_route on charity_routes (charity_id) where status = 'active' and kind = 'bank';
create unique index one_active_link_route on charity_routes (charity_id) where status = 'active' and kind <> 'bank';

create table statement_uploads (
  id uuid primary key default gen_random_uuid(),
  file_name text not null, uploaded_by text not null,
  lines int not null, new_lines int not null,
  has_numbers boolean not null,
  created_at timestamptz not null default now()
);
create table statement_lines (
  statement_id text primary key,                      -- the platform's own ID, so overlapping files are safe
  upload_id uuid not null references statement_uploads(id),
  line_no int not null,
  statement_type text, charity_name text not null, number_supplied text,
  paid_at timestamptz, status text,
  charity_ref text, givestar_ref text,
  currency text, amount numeric(14,2), payout_method text,
  read_as text not null check (read_as in ('bank','website','not_uk','review','dismissed')),
  reason text, parts int not null default 1,
  charity_id uuid references charities(id),
  decided_by text, decided_note text
);
create index on statement_lines (upload_id);
create index on statement_lines (charity_id);

alter table payout_runs add column auto_search_max numeric(14,2);
alter table register_entries add column insolvency text;
alter table payees add column charity_id uuid references charities(id);
alter table payees add column reused_from uuid;
create index on payees (charity_id);
alter table payees drop constraint payees_match_check;
alter table payees add constraint payees_match_check check (match in
  ('not_checked','matched','name_mismatch','removed','insolvent','not_found','confirmed_by_person'));

-- The verified flag is worked out, never typed in, so it cannot drift from the evidence.
create view charity_status with (security_invoker = true) as
select c.*,
  case when c.bank_verified_at is not null and b.id is not null then b.id
       when c.web_verified_at is not null and l.id is not null then l.id end as route_id,
  case when (c.bank_verified_at is not null and b.id is not null) or (c.web_verified_at is not null and l.id is not null) then 'verified'
       when c.bank_verified_at is not null or c.web_verified_at is not null then 'verified_needs_details'
       else 'not_verified' end as flag
from charities c
left join charity_routes b on b.charity_id = c.id and b.status = 'active' and b.kind = 'bank'
left join charity_routes l on l.charity_id = c.id and l.status = 'active' and l.kind <> 'bank';

-- Stored bank details always take two people.
create function approve_route(r_id uuid, who_by text) returns void language plpgsql as $$
declare r charity_routes;
begin
  select * into r from charity_routes where id = r_id for update;
  if not found then raise exception 'Details not found'; end if;
  if r.status <> 'proposed' then raise exception 'These details are already %', r.status; end if;
  if r.added_by = who_by then raise exception 'A different person must approve bank details you added'; end if;
  update charity_routes set status = 'retired' where charity_id = r.charity_id and status = 'active' and kind = 'bank';
  update charity_routes set status = 'active', approved_by = who_by, approved_at = now() where id = r_id;
  insert into audit_log(who, action, detail) values (who_by, 'stored_details_approved', jsonb_build_object('charity_id', r.charity_id, 'route_id', r_id));
end $$;

-- Approves a whole imported file. The person who imported it cannot approve it.
create function approve_batch(b_id uuid, who_by text) returns int language plpgsql as $$
declare r record; n int := 0;
begin
  for r in select id from charity_routes where batch = b_id and status = 'proposed' order by id loop
    perform approve_route(r.id, who_by); n := n + 1;
  end loop;
  if n = 0 then raise exception 'Nothing in this file is waiting for approval'; end if;
  return n;
end $$;

create index on audit_log ((detail->>'charity_id'));

alter table charities enable row level security;
alter table charity_routes enable row level security;
alter table statement_uploads enable row level security;
alter table statement_lines enable row level security;
revoke execute on function approve_route(uuid,text) from public;
revoke execute on function approve_batch(uuid,text) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname='anon') then
    revoke all on all tables in schema public from anon, authenticated;
    revoke execute on all functions in schema public from anon, authenticated;
  end if;
end $$;

commit;
