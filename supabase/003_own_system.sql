-- givestar payment finder: leave out charities that are on givestar's own system (KYC = Yes on the payout list)
-- Run once, after 002_charity_records.sql. It deletes no data.

begin;

alter table payees drop constraint payees_intake_check;
alter table payees add constraint payees_intake_check check (intake in
  ('ready','test_row','marked_do_not_use','own_system','nothing_to_pay','number_invalid','not_on_uk_charity_register'));

alter table charities add column own_system boolean not null default false;

-- Lists uploaded before this change
update payees set intake = 'own_system' where kyc_done and intake in ('ready','nothing_to_pay','number_invalid','not_on_uk_charity_register')
  and not exists (select 1 from audit_log a where a.payee_id = payees.id and a.action = 'kyc_marked_done')
  and not exists (select 1 from charities c where c.id = payees.charity_id and c.kyc_done and exists
    (select 1 from audit_log a join payees o on o.id = a.payee_id where o.charity_id = c.id and a.action = 'kyc_marked_done'));
update payees set crawl = 'not_queued' where intake = 'own_system' and crawl in ('queued','running');
update charities c set own_system = true, kyc_done = false where exists (select 1 from payees p where p.charity_id = c.id and p.intake = 'own_system');

-- Two more answers: 'own_system', and 'paid_not_listed' for a charity seen on a statement but never on a list for this tool.
drop view charity_status;
create view charity_status with (security_invoker = true) as
select c.*,
  case when c.own_system then null
       when c.bank_verified_at is not null and b.id is not null then b.id
       when c.web_verified_at is not null and l.id is not null then l.id end as route_id,
  case when c.own_system then 'own_system'
       when (c.bank_verified_at is not null and b.id is not null) or (c.web_verified_at is not null and l.id is not null) then 'verified'
       when c.bank_verified_at is null and c.web_verified_at is null then 'not_verified'
       when exists (select 1 from payees p where p.charity_id = c.id and p.intake = 'ready') then 'verified_needs_details'
       else 'paid_not_listed' end as flag
from charities c
left join charity_routes b on b.charity_id = c.id and b.status = 'active' and b.kind = 'bank'
left join charity_routes l on l.charity_id = c.id and l.status = 'active' and l.kind <> 'bank';

do $$ begin
  if exists (select 1 from pg_roles where rolname='anon') then revoke all on charity_status from anon, authenticated; end if;
end $$;

commit;
