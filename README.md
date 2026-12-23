# givestar payment finder (pilot)

Upload each month's payout CSV. Charities paid before get their stored details. The rest are checked against the register and searched for ways to pay. It never sends money.

## Set up

1. **Supabase:** create a new project in eu-west-1. In the SQL editor, run `supabase/schema.sql`, then `supabase/002_charity_records.sql`, then `supabase/003_own_system.sql`. Skip any you have already run.
2. **People:** in Supabase, go to Authentication and turn off new sign-ups. Add each person as a user with a password. Then run the `insert into app_users` example at the bottom of `schema.sql` with their real, lower-case email addresses. You need at least two people: one to check and another to approve.
   - viewer: sees results with bank details masked
   - checker: uploads, searches, checks and rejects
   - approver: also approves and downloads the payment list
   - admin: also changes settings and imports register files
3. **GitHub and Netlify:** upload these files to a new private repo and link it to a new Netlify site. Your Netlify plan must include background functions.
4. **Netlify environment variables**, then redeploy:

| Name | Value |
|---|---|
| `SUPABASE_URL` | Project URL |
| `SUPABASE_ANON_KEY` | Public (anon) key |
| `DATABASE_URL` | Supabase, Connect, Transaction pooler address, including the password |
| `DATABASE_CA` | The whole SSL certificate downloaded from Supabase database settings |
| `WORKER_SECRET` | A random string of 32 or more characters |
| `CRAWLER_CONTACT` | A web page or mailbox shown to website owners. Choose one you monitor |
| `BRAVE_SEARCH_KEY` | Optional, recommended. Finds missing websites, bank details on pages not linked from Donate, and JustGiving or similar pages showing the charity's number. Paid service, up to three lookups per charity searched |
| `REQUIRE_MFA` | Optional. `no` turns off the authenticator app step for the pilot. Remove it and redeploy to turn it back on |

5. **First sign-in** asks each person to set up an authenticator app, unless `REQUIRE_MFA` is `no`.

## Each month

1. **Upload the payout list.** Leave "Search automatically" ticked. The tool loads the England and Wales register, then searches only charities that are not verified, are within the amount limit, and have not been searched in the last 90 days. For Scotland and Northern Ireland, import each regulator's CSV first.
2. **Download payment routes (Excel).** One sheet has a row per charity. The other lists every way to pay in fallback order.
3. **Check new bank details:** run Confirmation of Payee, confirm with the charity using the **register's** contact details, and save the check. A different person approves.
4. **Make the payments** outside the tool.
5. **Upload the statement report** under Statements. Paid charities are marked verified.
6. **Add missing details** under Charity records: download the charities needing details, fill in the account or page used, and upload the file. A different person approves the bank details.

## KYC = Yes

A line with KYC = Yes is a charity on givestar's own system. It is counted on screen so the totals agree with the file, then ignored: no register check, search, export or request for details. If a later list shows it as No, it comes back into the tool.

## The verified flag

| On the statement | Read as |
|---|---|
| GiveStar Ref says `paid via website`, with or without `(x2)` | Website |
| Both references are the same | Bank transfer |
| References differ only at the start, such as `STMT-NOV2026--9` and `GS-NOV2026--9` | Bank transfer |
| Not in GBP, or paid through GoodStack | Not used |
| Anything else, such as `paid via website (CRY)` or a returned status | A person settles it |

- **Verified:** a payment was seen and the details used are stored. Not searched again.
- **Verified, details needed:** a payment was seen, but the statement does not say which account or page. Details are filled in automatically only if two people had already approved the bank details, or if the page was the only one on file.
- **Paid, not on a list yet:** seen on a statement but never on a list for this tool, so nothing is asked for. If it appears on a later list, it is recognised as paid before.
- The register is still checked every month. A charity that is removed, insolvent or in administration is held even if verified.
- If a payment is returned, remove the flag on the charity's record. The old details are never reattached automatically.
- **Charity numbers:** the statement export does not include them yet, so charities are matched by exact name. Once a column called `Charity Number` or `Charity #` is added, it is used with no change to the tool.

## Rules the database enforces

- The checker cannot approve their own check, and nobody can approve bank details they added or imported.
- Approval needs a register match, confirmation with the charity and, for bank details, a Confirmation of Payee match or close match.
- Payment links cannot be approved until an admin records that compliance has agreed.
- The audit log cannot be edited or deleted.

## Limits of the pilot

- It respects each site's robots rules, reads up to 10 pages per charity, and does not run a full browser. Sites that need one are reported as such.
- Confirmation of Payee is done outside the tool and the result is recorded here.
- It stores a text extract, page address, time and page fingerprint as evidence, not a screenshot.
- Without `BRAVE_SEARCH_KEY`, giving pages are found only through links on the charity's own site.
- A statement line shows that a payment was recorded, not that the charity received it.
- Some small charities publish an individual's account, which is personal data. Complete a DPIA before the full run.

## Tests

`npm install && npm test`. For a demo with made-up websites: `npm run dev`.
