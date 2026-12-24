# The database copy: what to do when something is wrong

For the person on duty. Postgres copies every change of the old database into the new one. This page says what to do when that stops.

**The old system keeps working whatever happens here.** Clients can book. There is time to read.

## Three rules

1. Never change a value in the old database to make the copy work. If a value there is wrong, staff correct it in the old system, as they always do.
2. Never open the server log and paste from it. It can hold an email or a phone number, and more of them when the server is set to log every statement (`log_statement`). These commands print only tables, ids and kinds, and the copy's password never gets into a log.
3. Do not leave the copy stopped and go home. The old database keeps every change until the copy takes it, and its disk can fill up. The status always says how much it holds.

## Where to begin

Every command is run in the koott-b folder and begins the same way:

    node scripts/database-copy/copy.js status

(On production each command also needs `--allow-production` at the end, and only the owner of the system runs it.)

Status changes nothing. It says how the copy is, and "Answer: 3" for number 3 below. Its exit code is 0 when all is well, 1 when somebody must look, 3 when changes are on their way, 2 when it could not look.

After every answer, run these two. You are done when the first says HEALTHY and the second says EQUAL:

    node scripts/database-copy/copy.js status
    node scripts/database-copy/copy.js compare

`compare` reads every row. A change that is still on its way counts as a difference, so if it names a few rows while people are booking, wait a minute and run it again. Rows that stay in the list are real: answer 13.

If a command says "Postgres refused it (code 42501 …): this login may not do that" while it only reads, the login in `OLD_DATABASE_URL` may not see every row of the old database. It was stopped on purpose: it would otherwise see fewer rows, or none, and call that a difference. Use the login that owns the tables (`postgres` on Supabase).

In the commands below, write your own initials for `AB`, and the table and id that status printed for `<table>` and `<id>`.

## The answers

### 1. A row with the same id is already on the new side

Somebody or something wrote into the new database. The row from the old side is the right one.

1. `copy.js take-out <table> <id>` shows what it would do.
2. `copy.js take-out <table> <id> --yes --by=AB` removes the row of the new side. It is kept whole in the table `production_upgrade.taken_out`, in case it was a real booking. Tell the builder.
3. The copy goes on by itself within about 10 seconds.

### 2. Another row on the new side already has a value that may be there only once

Status prints two rows: the one that arrives ("Row") and the one "In the way".

- Take out the one **in the way**, as in answer 1. Use its id, not the id of the row that arrives.
- If the command says the row is also on the old side, then the old side really has both. Do not skip. Stop and call the builder: the new database has a rule the old one does not.
- If status says no row in the way was found, run status once more; then call the builder.

### 3. A value does not fit the new side

Such as a word in a time. The copy cannot take this change, so it must pass over it.

1. `copy.js skip` lists **everything** that would be passed over. It is one whole transaction of the old side and can hold more rows than the one with the bad value.
2. Copy the line it prints at the end, with your initials: `copy.js skip --yes=<number it printed> --by=AB`. The rows are written down as "not repaired".
3. Ask staff to correct the value in the old system. Give them the table, the id and the column.
4. `copy.js repair` puts every row that was passed over right, with what the old side has now. If it says a row still holds something wrong, do step 3 and run it again.

Until every row is repaired, status says NOT EQUAL and names them. If the copy stops again at a later change of the same row, do the same again.

**During the first load** there is nothing to skip. Do step 3; the copy goes on by itself within about 10 seconds.

### 4. The old side has a new column

Somebody added a column to the old database. Nothing is lost.

1. `copy.js add-column <table>.<column>` with the name status printed. Run it once for each column it names.
2. The copy goes on by itself within about 10 seconds.
3. `copy.js compare <table>`. For each row it names: `copy.js repair <table> <id>`.
4. Tell the builder. A migration and an answer in the list of differences are needed before the switch.

If status says the new side does not have the **table**, call the builder.

### 5. A table was emptied in one go on the old side

First ask whether that was meant. If it was not, call the builder at once: the new side may be the only place that still has those rows. Do not skip and do not start again.

If it was meant:

1. `copy.js skip`, then the line it prints, as in answer 3. It lists every table that was emptied; emptying one can empty others that belong to it.
2. For each of those tables: `copy.js repair <table> '*'`, with the quotes. It makes every row of that table what the old side has now, so rows that were added since stay.
3. If it says there are too many rows to repair one by one, use answer 7 at a quiet moment instead.

### 6. One database could not be reached, or they do not reach each other

Nothing is lost while the old side has room. When both are back, the copy goes on by itself.

1. See that both databases run and that the network between them is open.
2. If status says the old database does not let the copy in, its password was changed. Call the builder.
3. Look at how much the old side holds. If it is more than half of what it may, and it will take long, decide now: either get it going, or `copy.js remove` and start again later. Do not wait for the limit.

### 7. LOST: the pause was too long

The old side threw waiting changes away. They cannot be got back, so the new side starts again from empty. The old side is only read, and people can go on booking.

1. `copy.js again` says how many rows of the new side it will empty.
2. `copy.js again --yes` does it.
3. Run status until it says HEALTHY. The first load takes minutes, not hours.
4. `copy.js fill-in`

If step 2 says that `check.js` does not pass, or that a table is not as `production.json` says, the old side has changed since the copy was built. Nothing was emptied. Call the builder.

### 8. Something of a copy is left on the old side

This is also what is left when `start` could not begin because somebody's long transaction was open on the old side ("did not end within 300 seconds"). Then nothing is wrong: run `copy.js start` again at a quieter moment. Until then nothing is held for the copy.

Otherwise `copy.js remove` takes it all away and looks whether it is gone. If the new database no longer exists: `copy.js remove --old-side-only`. It is done only when it says "Removed, and looked at again".

### 9. Stopped by hand, or behind

- Stopped by hand: ask who stopped it and why. Then `copy.js resume`. If it says that tables have been open to other writes: `copy.js close`, then `copy.js compare`, repair what it names (answer 13), then resume.
- Behind: wait a few minutes. If it stays behind for more than 15 minutes and the amount the old side holds grows, call the builder.

### 10. Stopped, and the reason is not known

1. If status says the server log could not be read, the setting COPY_LOG is wrong or this machine may not read the log. On AWS the log can be downloaded by hand in the RDS console (the database, "Logs & events", the newest file). Then: `COPY_LOG=file:<where you saved it> node scripts/database-copy/copy.js status`. Delete the file afterwards; it can hold personal data.
2. If the log was read and does not say why, call the builder.

### 11. A table the copy does not send

- New on the old side: nothing stops, but its rows are not copied. Call the builder before the switch.
- Missing on the old side, a table or a column: somebody removed or renamed it. The new side still holds what was in it, and `compare` does not say EQUAL. Call the builder at once.

`copy.js remove` works also then: it takes the copy's login away whatever the tables are called now.

### 12. OPEN: others can write on the new side

While the old system leads, only the copy may write there.

1. `copy.js close`
2. `copy.js compare`, and repair what it names (answer 13).

### 13. Compare names rows that stay different

For each row: `copy.js repair <table> <id>`. It makes the row on the new side what the old side has: adds it, changes it, or removes it. A row "only on the new side" is removed for good by this. If it could be a real booking, use `copy.js take-out <table> <id>` instead, which keeps it aside.

One row is right to be only on the new side: the expense category "Razorpay fees", which `rules.js --on` adds at the switch. `compare` says so itself and does not count it. Leave it there.

If there are more than about 50, do not do them one by one. Call the builder; something else is wrong.

### 14. `open` says that the site cannot have these tables yet

At the switch the new site may only write when nothing is missing. `open` changes nothing until then, and names each thing with its number:

- **Tables never fully loaded:** `copy.js resume`, wait until status says HEALTHY, then `copy.js stop`. If the copy was removed meanwhile: answer 7.
- **Skipped rows not repaired:** `copy.js resume`, then `copy.js repair` (answer 3), then `copy.js stop`.
- **Not stopped:** `copy.js stop`.
- **Not compared, compared before the stop, or NOT EQUAL:** `copy.js compare`, without a table's name. If it names rows: `copy.js resume`, answer 13, `copy.js stop`, and compare again. The old system must be closed by then, or new bookings are named each time.
- **Rules still off:** `node scripts/production-upgrade/rules.js --on`. If it names rows that break a rule, staff correct them in the old system; then `copy.js resume`, `stop` and `compare` once more.

The whole order at the switch: the old system is closed, `status` says HEALTHY, `stop`, `fill-in --last`, `compare`, `rules.js --on`, `open`, and when everybody is content, `remove`.

## When to call the builder

When an answer says so, when a command says something that is not on this page, or when the same answer did not help twice. Until then nothing gets worse, as long as the amount the old side holds is less than half of what it may.
