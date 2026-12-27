# The copy trial

The copy from Supabase to Amazon is tried once with made-up rows, before anybody touches the live database (story 10.1). The old side is a new, empty Supabase project of its own. The new side is `koott_next` on the beta's server; the beta itself stays on `koott`. Tried on this Mac with Supabase's own server (`deploy/local-aws/copyTrialProof.js`). **Not tried yet: a hosted project and the real network. That is what the trial is for.**

**What this trial does not show:** real data, which can hold what nobody made up; closing the old side; opening the site on the new one; the way back; a copy that stands still for hours or days. Story 10.1 has steps of its own for some of them.

Commands of the old side run on a Mac in koott-b's folder. They ask for the address and do not show it. Nobody types an address into a command. They refuse every production project and Koott's demo; no word changes that.

    KOOTT_ENV=demo node scripts/copy-trial/old-side.js <command>

## 1. The project (the user, about 10 minutes)

1. Supabase, New project: region Mumbai, a new password of letters and digits only. **Nothing else is made in it**: no table, no user, no folder for files.
2. "Connect", **session pooler**, port 5432: copy the address. It may still say `[YOUR-PASSWORD]`; the password is then asked for alone. Not the transaction pooler (port 6543).
3. `… old-side.js status`. Good: `Empty: it can be filled.`, `wal_level): logical`, at least 4 free slots and senders. The certificate need not be downloaded: koott-b has it.

**Not known, and not in our documents:** the price; whether a free project allows logical replication; the limit of its disk; whether it sleeps when nobody uses it. The first is shown by Supabase when the project is made, the second by `status` after `fill` (`streaming changes: WORKS`). The other two stand in Supabase's window. If a free project refuses, a paid one is needed: the user decides.

## 2. Fill it (the user or Claude, 1 minute)

4. `… old-side.js fill`: about 500 rows. Good: `Filled: 41 tables, the same as production's`. For the real size later `fill full`: about 56,000 rows, production's numbers of 22 December.
   - `REFUSED: this project sorts text by …`: the line says what to do. Write it down for the report.
5. `… old-side.js status`. Good: exit code 0, `Filled`, `streaming changes: WORKS`, `its direct address: IPv6 yes`. `NO COPY CAN START HERE` as the last line, exit code 1: go no further.

## 3. The beta (about an hour, mostly waiting)

6. Do steps 1 to 3 of `infra/README.md`, "The trial of the copy on the beta: `--next`", and keep to the two rules below them. The order stands only there. The two addresses that the user stores in its step 3:
   - `OLD_DATABASE_URL`: the session pooler, `postgresql://postgres.<project>:<the project's password>@….pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/app/certs/supabase-root-2021.crt`
   - `COPY_LOGIN_URL`: the direct address, `postgresql://koott_copy:<a new password of 16 or more letters and digits>@db.<project>.supabase.co:5432/postgres?sslmode=require`

## 4. The copy (half an hour)

Each command: `node deploy/release/task.js copy <word> --next --target staging`.

7. `copy start`. Good: `The copy has started: 37 tables.` If it says that the server could not reach the old one: IPv6 does not work, and Supabase's paid IPv4 address is the user's decision.
8. On the Mac at the same time: `… old-side.js write --minutes=10`. Good: the last lines count new, changed and deleted rows, one transaction that was open for minutes, two updates of many rows, what staff change (a therapist, a plan, a line of the price list), and hold no `NOT DONE`.
9. `copy status` meanwhile, and after it until it says `HEALTHY`, exit code 0. While the long transaction is open, its rows cannot have arrived yet.
10. `copy fill-in`, then `copy compare`. Good: the last line begins with `match`, exit code 0.

## 5. Another round, or the end

11. `copy remove --next`. Good: `Removed, and looked at again`. If the way back was tried too: first `back.js end` and `senderLogin.js --away`.
12. `… old-side.js empty` shows what it would take away; `… old-side.js empty --yes` does it. Good: `Emptied, and looked at again`. It refuses while something of the copy still stands there.
    - Another round, before the release of "The end": `fill full`, then `copy again --next` in place of `copy start --next`, and on from step 8.
    - **A release brought a new migration in the meantime.** Then `copy again --next` says `does not have every migration`, because a release brings it into `koott` and `koott_fresh`, not into `koott_next`. The copy is taken away by then (step 11). Type these two, one after the other:

          node deploy/release/task.js copy migrate --next --target staging
          node deploy/release/task.js copy again --next --target staging

      Good: `koott_next has every migration of this release`, exit code 0, then `The copy has started: 37 tables.` Exit code 1 of the first: a migration did not go in, and its lines name the file. The beta is not touched. Call the builder.
    - The end: the user deletes the project in Supabase (project settings, General, Delete project), and `OLD_DATABASE_URL` and `COPY_LOGIN_URL` under `/koott/staging/task/`, and makes a release right after: the one-off task names them and does not start without them. Then `databaseCopyWayOut` back to `false`, deployed.
    - What stays: `FRESH_DATABASE_URL`, because each release then brings `koott_fresh` along, and the second part of the trial needs it. And `koott_next` with its rows. `make-next` refuses it as long as it holds rows. Every round that is wanted comes before the release of "The end", because without the two addresses no copy starts.

The project's own data is made up, but its address opens it: it goes into no chat, no ticket and no commit.
