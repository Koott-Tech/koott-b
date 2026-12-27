# The database copy: what to do when something is wrong

For the person on duty. Postgres copies every change of the old database into the new one. This page says what to do when that stops.

**Nobody starts the copy against production (`start`, `again`) without the user's own yes, given for that day.** It puts a publication, a slot and a login into the live database.

**The old system keeps working whatever happens here.** Clients can book. There is time to read.

## Three rules

1. Never change a value in the old database to make the copy work. If a value there is wrong, staff correct it in the old system, as they always do.
2. Never open the server log and paste from it. It can hold an email or a phone number, and more of them when the server is set to log every statement (`log_statement`). These commands print only tables, ids and kinds, and the copy's password never gets into a log.
3. Do not leave the copy stopped and go home. The old database keeps every change until the copy takes it, and its disk can fill up. The status always says how much it holds.

## Where to begin

**The settings.** Every command needs `OLD_DATABASE_URL` and `DATABASE_URL`; `start` and `again` need `COPY_LOGIN_URL` too. The top of `scripts/database-copy/sides.js` says what each is. On AWS the one-off task has them, and every command on this page runs there. Anywhere else they come from a file the builder gives you, one `NAME='value'` on each line, with the quotes. Load it once in each new terminal window, then stay in that window:

    set -a; . <the file>; set +a

If a command says "OLD_DATABASE_URL is not set", the file was not loaded. The file holds passwords: do not send it on.

Every command is run in the koott-b folder and begins the same way:

    node scripts/database-copy/copy.js status

(On production each command also needs `--allow-production`, and only the owner of the system runs it.)

Status changes nothing. After a stop, or while the copy is stuck, it can look for about 15 seconds before it answers. It says how the copy is, and "Answer: 3" for number 3 below. Its exit code is 0 when all is well, 1 when somebody must look, 3 when changes are on their way, 2 when it could not look, and 4 when somebody must act now (answer 16).

A check that runs status every five minutes reads the line that begins with `Health:`. So a problem shows there at the next look, but that the new side is behind can show ten minutes after its limit, because the time is counted from look to look while the copy is at work. It says `healthy`, or `problem` with the cause. Two limits belong to it: `--behind-minutes=5` and `--held-percent=50` (of what the old side may keep for the copy). Write other numbers behind `status` to change them.

**HEALTHY means that the copy is running, not that the rows are the same.** A row can be missing while status says HEALTHY; only `compare` finds that. So always run `compare` too, also when the first status says HEALTHY.

**A command that only shows what it would do ends with exit code 1.** `skip`, `take-out`, `again` and `repair <table> '*'` without `--yes` change nothing: they say what they would do and print the command that does it. That 1 is not a failure.

**When status says OPENED, the site already works on the new side.** Its new bookings and payments are only there. Answers 1 to 14 no longer hold, `differ` is then normal, and nobody resumes, repairs or starts the copy again. Only answers 15 to 18 count.

Until then, at the beginning and after every answer, run these two. You are done when the first says HEALTHY and the last line of the second begins with `match`:

    node scripts/database-copy/copy.js status
    node scripts/database-copy/copy.js compare

`compare` reads every row on both sides and changes nothing in them. Its last line begins with one of three answers:

- `match` (exit code 0): every value of every row is the same. Differences somebody accepted are still listed.
- `differ` (exit code 1): it names the table, the id and the column of each. Answer 13.
- `could not compare` (exit code 2): it says why. Then nobody knows whether the two are the same. Answer 19.

It can run while people are booking. A row that is not the same at first is looked at again once the copy has brought everything up to then, so what it names is real and not only on its way.

If a command says "Postgres refused it (code 42501 …): this login may not do that" while it only reads, the login in `OLD_DATABASE_URL` may not see every row of the old database. It was stopped on purpose: it would otherwise see fewer rows, or none, and call that a difference. Use the login that owns the tables (`postgres` on Supabase). For `status` and `compare` the copy's own login, `koott_copy`, is enough, and that one cannot write.

In the commands below, a name alone, such as `stop`, is short for `node scripts/database-copy/copy.js stop`. Write your own initials for `AB`, and the table and id that status printed for `<table>` and `<id>`.

## The answers

### 1. A row with the same id is already on the new side

Somebody or something wrote into the new database. The row from the old side is the right one.

1. `node scripts/database-copy/copy.js take-out <table> <id>` shows what it would do.
2. `node scripts/database-copy/copy.js take-out <table> <id> --yes --by=AB` removes the row of the new side. It is kept whole in the table `production_upgrade.taken_out`, in case it was a real booking. Tell the builder.
3. The copy goes on by itself within about 10 seconds.

### 2. Another row on the new side already has a value that may be there only once

Status prints two rows: the one that arrives ("Row") and the one "In the way".

1. Take out the one **in the way**. Use its id, not the id of the row that arrives. This shows what it would do:

       node scripts/database-copy/copy.js take-out <table> <id in the way>

2. This removes it from the new side. It is kept whole in the table `production_upgrade.taken_out`:

       node scripts/database-copy/copy.js take-out <table> <id in the way> --yes --by=AB

3. The copy goes on by itself within about 10 seconds.
4. Tell the builder, with the table and the id. It could be a real client.

**If it names rows that belong to it** (the bookings of a client, by table, number and id), it refuses and changes nothing: without it they would belong to nobody. It does the same in answer 1.

- They too are only on the new side, so they can be a real client's bookings. Write the list down and tell the builder before you go on.
- Then take each of them out first, with the same two commands, and the row in the way last. If one of them has rows of its own, it names those: begin with them.
- If one is in "a table the copy does not fill", these commands cannot take it out. Call the builder.

Two more things can happen:

- If the command says the row is also on the old side, then the old side really has both. Do not skip. Stop and call the builder: the new database has a rule the old one does not.
- If status says no row in the way was found, run status once more; then call the builder.

### 3. A value does not fit the new side

Such as a word in a time. The copy cannot take this change, so it must pass over it.

1. `node scripts/database-copy/copy.js skip` lists **everything** that would be passed over. It is one whole transaction of the old side and can hold more rows than the one with the bad value.
2. Copy the line it prints at the end, with your initials: `node scripts/database-copy/copy.js skip --yes=<number it printed> --by=AB`. The rows are written down as "not repaired". From here the copy runs on, so steps 3 and 4 can wait until the morning.
3. Ask staff to correct the value in the old system. Give them the table, the id and the column.
4. `node scripts/database-copy/copy.js repair` puts every row that was passed over right, with what the old side has now. A row that the new side still refuses is named as NOT repaired and the others are done; do step 3 for it and run it again. If it says that another row must be repaired first, that one may have come right in the same run: run it again.

Until every row is repaired, status says DIFFER and names them. If the copy stops again at a later change of the same row, do the same again.

Other changes of a row that was passed over do not stop the copy. If some of them wait in front of the next bad value, `skip` says how many and lets the copy get past them first. That takes up to 10 seconds for each. If you stop the command meanwhile, nothing is lost: run it again.

**During the first load** there is nothing to skip. Do step 3; the copy goes on by itself within about 10 seconds.

### 4. The old side has a new column

Somebody added a column to the old database. Nothing is lost.

1. `node scripts/database-copy/copy.js add-column <table>.<column>` with the name status printed. Run it once for each column it names.
2. The copy goes on by itself within about 10 seconds.
3. `node scripts/database-copy/copy.js compare <table>`. For each row it names: `node scripts/database-copy/copy.js repair <table> <id>`.
4. Tell the builder. A migration and an answer in the list of differences are needed. Until then `compare` says `could not compare` and names the column, and no day counts as clean.

If status says the new side does not have the **table**, call the builder.

### 5. A table was emptied in one go on the old side

First ask whether that was meant. If it was not, call the builder at once: the new side may be the only place that still has those rows. Do not skip and do not start again.

If it was meant:

1. `node scripts/database-copy/copy.js skip`, then the line it prints, as in answer 3. It lists every table that was emptied; emptying one can empty others that belong to it.
2. For each of those tables: `node scripts/database-copy/copy.js repair <table> '*'`, with the quotes. It says how many rows it would add, change and delete. If that is what you expect: `node scripts/database-copy/copy.js repair <table> '*' --yes --by=AB`. It makes every row of that table what the old side has now, so rows that were added since stay. The rows it deletes are kept whole in `production_upgrade.taken_out`.
3. If it says there are too many rows to repair one by one, use answer 7 at a quiet moment instead.

### 6. One database could not be reached, or they do not reach each other

Nothing is lost while the old side has room. When both are back, the copy goes on by itself.

1. See that both databases run and that the network between them is open.
2. If status says the old database does not let the copy in, its password was changed. Call the builder.
3. If status says ACT NOW, or it will take longer than an hour: answer 16. Do not wait for the limit.

### 7. LOST: the pause was too long

The old side threw waiting changes away. They cannot be got back, so the new side starts again from empty. The old side is only read, and people can go on booking.

1. `node scripts/database-copy/copy.js again` says how many rows of the new side it will empty.
2. `node scripts/database-copy/copy.js again --yes` does it.
3. Run status until it says HEALTHY. The first load takes minutes, not hours.
4. `node scripts/database-copy/copy.js fill-in`

If step 2 says that `check.js` does not pass, or that a table is not as `production.json` says, the old side has changed since the copy was built. Nothing was emptied. Call the builder.

### 8. Something of a copy is left on the old side

This is also what is left when `start` could not begin because somebody's long transaction was open on the old side ("did not end within 300 seconds"). Then nothing is wrong: run `node scripts/database-copy/copy.js start` again at a quieter moment. Until then nothing is held for the copy.

Otherwise `node scripts/database-copy/copy.js remove` takes it all away and looks whether it is gone. If it says that rows never reached the new side: answer 15. If the new database no longer exists: `node scripts/database-copy/copy.js remove --old-side-only`. It is done only when it says "Removed, and looked at again".

### 9. Stopped by hand, or behind

- Stopped by hand: ask who stopped it and why. Then `node scripts/database-copy/copy.js resume`. If it says that tables have been open to other writes: `node scripts/database-copy/copy.js close`, then `node scripts/database-copy/copy.js compare`, repair what it names (answer 13), then resume.
- Behind: wait a few minutes. If it stays behind for more than 15 minutes and the amount the old side holds grows, call the builder.

### 10. Stopped, and the reason is not known

Nobody needs the server's log for these answers. Status finds out by itself where the copy stands and why, from the two databases. When it says that the reason is not known, no row that waits explains it.

1. If status says that this login may not ask how far the new side has come: the new server's admin runs `node scripts/database-copy/rights.js` once. Then run status again.
2. Otherwise wait a minute and run status once more. An answer with a number from 1 to 6 may stand there now.
3. If it still says STOPPED, call the builder. Give them the line "It stands at the transaction …": the position and the tables, nothing else. `skip` refuses here, and that is right: the transaction may be a good booking, and the reason something else.

For the builder: where the server's log can be read, `COPY_LOG=container:<name>`, `rds:<instance>` or `file:<path>` lets status look there too, when it has found nothing itself. On AWS the log leaves out the table and the position on purpose, so it does not help there. No part of the log is printed. A file that was downloaded is deleted afterwards; it can hold personal data.

### 11. A table the copy does not send

- New on the old side: nothing stops, but its rows are not copied. Call the builder before the switch.
- Missing on the old side, a table or a column: somebody removed or renamed it. The new side still holds what was in it, and `compare` says `could not compare`. Call the builder at once.

`node scripts/database-copy/copy.js remove` works also then: it takes the copy's login away whatever the tables are called now.

### 12. OPEN: others can write on the new side

While the old system leads, only the copy may write there.

1. `node scripts/database-copy/copy.js close`
2. `node scripts/database-copy/copy.js compare`, and repair what it names (answer 13).

### 13. Compare names rows that stay different

**Write down the table, the id and the time, and tell the builder, also when the repair worked. A row does not go missing by itself.**

For each row: `node scripts/database-copy/copy.js repair <table> <id>`. It makes the row on the new side what the old side has: adds it, changes it, or removes it. A row "only on the new side" is removed for good by this. If it could be a real booking, use `node scripts/database-copy/copy.js take-out <table> <id>` instead, which keeps it aside. If it says that another row must be repaired first (a session before the Wix booking it names is there, or a booking that sessions still name), go through the other rows of the list, then do this one again. If two rows name each other in every round, call the builder; the way out is `node scripts/database-copy/copy.js again` at a quiet moment.

**If the difference is meant to stay,** somebody accepts it by name, one column at a time. First the reason, without a name, an address or a number of a person, because it is printed on every report:

    node scripts/database-copy/copy.js accept <table> <id> <column> --reason="<why>" --by=AB

For a row that only one side has, or a row of a skipped transaction, write `'*'` as the column. An accepted difference stays on every report, apart from the others, and `compare` can say `match`. As soon as either side's value changes, it counts as a difference again and has to be accepted anew.

"For staff, and no difference" lists rows that point at a deleted record on both sides. They are the same, and nothing has to be done for the copy.

One row is right to be only on the new side: the expense category "Razorpay fees", which `rules.js --on` adds at the switch. `compare` says so itself and does not count it. Leave it there.

If the row is a therapist's, or a package of theirs, and the therapist was deleted on the old side after `fill-in`, the repair fails with code 23503. The copy itself goes on. Call the builder; the way out is `node scripts/database-copy/copy.js again` at a quiet moment.

If there are more than about 50, do not do them one by one. Call the builder; something else is wrong.

### 14. `open` says that the site cannot have these tables yet

At the switch the new site may only write when nothing is missing. `open` changes nothing until then, and names each thing with its number:

- **Tables never fully loaded:** `node scripts/database-copy/copy.js resume`, wait until status says HEALTHY, then `node scripts/database-copy/copy.js stop`. If the copy was removed meanwhile: answer 7.
- **Skipped rows not repaired:** `node scripts/database-copy/copy.js resume`, then `node scripts/database-copy/copy.js repair` (answer 3), then `node scripts/database-copy/copy.js stop`.
- **Not stopped:** `node scripts/database-copy/copy.js stop`.
- **Not compared, compared before the stop, or the answer was not `match`:** `node scripts/database-copy/copy.js compare`, without a table's name. If it names rows: `node scripts/database-copy/copy.js resume`, answer 13, `node scripts/database-copy/copy.js stop`, and compare again. The old system must be closed by then, or new bookings are named each time.
- **Rules still off:** `node scripts/production-upgrade/rules.js --on`. If it names rows that break a rule, staff correct them in the old system; then `node scripts/database-copy/copy.js resume`, `stop` and `compare` once more.

- **The old side still takes writes:** a booking there would be lost. It names what is still open, and it tried: as each role of the old system's API a write that names no row. Close it: answer 22; these commands never do that themselves. If a login is named, that login has its own exception or a right of its own. A session that wrote before and is not done ends by itself, mostly within a minute; then run the command again. Our own two are never named: `koott_copy`, which may only read there, and `koott_back`, with which a return feed writes.
- **The return feed is marked and does not run:** what the site takes would not reach the old side. `node scripts/database-copy/back.js start`, then `node scripts/database-copy/back.js status` until it says ARRIVED. Answer 21.
- **It opens and says NO WAY BACK:** nobody marked a point for the return feed. The site works, but going back then means that staff enter what it took by hand. If a way back is wanted, run `node scripts/database-copy/copy.js close` at once and call the builder.
- **A way back to the old system ended here, and this database is not opened:** `back.js end --going-back` ran here, so the old system may be the one in use, and two systems would then take bookings. That question stands until `open` has answered it, also after a second `mark` and whatever ends it. `open` needs the old database for this: closed (answer 22) and exactly as it was at that end.
  - **The old system took writes since,** or took them already, or had rows nobody can place: the old system is the one in use. This database is not opened any more: answer 18, "Another try".
  - **It could not be reached:** `--old-side-gone` is not enough. Run it again when it can be reached. Only when that database was destroyed for good, and a person decided so: `node scripts/database-copy/copy.js open --old-side-destroyed --by=<initials> --seen="<what you saw>"`, such as "Supabase's page says the project is deleted". No answer alone may be a fault of the network, so look first.
  - **Its server answered and did not let the command in:** a wrong password, a wrong name, no room. That database is there, and neither word is taken. Put `OLD_DATABASE_URL` right.
  - **Supabase's pooler says that it does not find the tenant:** it answers so for a deleted project, and for a mistyped address too. It counts as no answer. So first compare `OLD_DATABASE_URL` letter by letter with the one on Supabase's page, then look there whether the project still exists.
- **It says it was open already:** then it changed nothing and did not look at the old side. `node scripts/database-copy/back.js compare` looks at every row of both sides. What the site itself took is different by right when no feed runs; a row that is only on the old side is a booking or payment missing here.
- **Rows changed after the copy was stopped:** the old side took a booking or a payment after `stop`, and it is not here. Close the old side first. Then `node scripts/database-copy/copy.js resume`, wait until status says HEALTHY, `stop`, `compare`, `open`.
- **The old side keeps no list any more, and the two sides are not equal:** the copy was removed too early. `node scripts/database-copy/copy.js compare` names the rows. Call the builder.

**A site that was opened before:** after `close`, a second `open` gives the tables back as they are, with everything the site wrote in between. The five rules must be on. Last of all it looks at the rows of the old side, whatever the notes say, because somebody may have gone back without `back.js end`. It takes a few seconds, and refuses when the old side has rows of its own:

- **Written or deleted by the old system:** it names each row. One that is missing there was deleted there. When the old system is the one in use, go back in order: answer 18. When Koott stays here, staff look at each of them in the old system and write down what is missing here. Then `node scripts/database-copy/copy.js open --looked-at=<the number it said> --by=AB`, and they enter it at once. If more have come since, it refuses again. When no feed had brought everything, it also says: "A row it deleted or a password it changed is not in this list; look for those too." Then nothing but looking in the old system finds those.
- **The feed has not brought everything:** a row that is different can then be on its way, so nobody knows. `node scripts/database-copy/back.js status` until it says ARRIVED, then `open` again. If the feed cannot go on, answer 21, or look at each row as above.
- **The old side is not what it was, or nobody noted what it was:** every row that is there and not the same is named, because the old system does not always write down when it changed one. Some may have been changed here and not there. As the first one.
- **Rows that were left behind when the way back was given up, or passed over with `skip`:** as the first one. Do not run `back.js repair` before staff looked: it writes over what stands there.
- **It names no row and still asks for `--looked-at=0`:** the old side is not what it was, or nobody could tell when the way back was given up what the old system had done. A password may have been changed there, or a row deleted. Staff look in the old system for what was done since then. Then `node scripts/database-copy/copy.js open --looked-at=0 --by=AB`.

 The first moment and the amount Razorpay held stay, so nothing has to be entered again. What came late on the old side is still named by `remove`. It is different when the old system leads again: `node scripts/database-copy/copy.js resume`, `start` and `again` forget the moment and the amount, and the next `open` is a first one. They refuse as long as nobody says that Koott goes back to the old system: answer 18. koott-b reads the moment afresh each time, so it needs no restart.

`open` looks at the old side itself, at the last moment. Only when that database is gone for good: `node scripts/database-copy/copy.js open --old-side-gone --by=<initials> --seen="<what you saw>"`. Then nobody knows whether something came at the end. It is not taken when a server answered. After a site was open before, `open` goes on when the old side takes writes and has no row of its own yet, and says `LOOK AT THE OLD SIDE`: close it. When the schema `production_upgrade` was dropped here, nobody knows whether a way back ended, so `--old-side-gone` is not enough then: `--old-side-destroyed`, as above.

The whole order at the switch: the old side is closed, so that it refuses every write (answer 22); the last changes arrive and `status` says HEALTHY, `stop`, `fill-in --last`, `compare`, `back.js mark`, the content load, `rules.js --on`, `back.js start` and `back.js status` until it says ARRIVED, what Razorpay holds looked up (answer 17), `open`. `remove` comes in the same night, right after the opening: from then on the first copy can never go on, the way back goes over the return feed (answer 18) and needs nothing of it, and what it keeps would fill the old database's disk. `node scripts/switch/night.js` leads through all of it and says what is next.

**After the switch, and before the first client is deleted on the new system:** `production_upgrade.taken_out` keeps whole rows that were taken out of the new side, so personal data, and a deletion does not reach them. Staff look at its rows; then the owner of the database runs `drop table if exists production_upgrade.taken_out;` by hand. No command does that. `remove` and `status` say PERSONAL DATA until it is gone.

After `remove`, the server's admin also takes back the right that only the copy needed: `revoke pg_create_subscription from koott_owner;`. No command does that either.

### 15. `remove` says that rows never reached the new side

What `remove` takes away on the old side is the only list of them. It names each table and id, and removes nothing.

- **Before `open`:** `node scripts/database-copy/copy.js resume`, wait until status says HEALTHY, then `node scripts/database-copy/copy.js stop` and `node scripts/database-copy/copy.js remove`.
- **After `open`:** the old system took something after the switch, such as a payment that was reported late. The copy cannot bring it any more. Look each row up in the old system and enter it in the new one. A row can also be named because it was changed on both sides since; then the new side is right.
- **The site was not opened yet, and a return feed is marked:** going back is short only as long as the first copy can go on. To go back, answer 18. If the copy shall go all the same, `remove` prints the command with its word, `--end-short-way-back`; the new side is then loaded anew at another try. After `back.js end` or `back.js end --leave` it does not ask.
- When each is dealt with, or when they may be lost (a trial that is thrown away): `node scripts/database-copy/copy.js remove --leave=<the number it said>`. If more have come since, it refuses again.
- If it says that what never arrived is **not known**, the list is gone. Only when the new side is not in use, or `compare` says `match`: `node scripts/database-copy/copy.js remove --leave=all`. After `open` that command says GIVEN UP and names the rows once more when it can. They can be bookings and payments that nobody has entered: keep that list.

### 16. ACT NOW: the old side holds too much, or has waited too long

The live database keeps every change on its own disk until the copy takes it. Status says ACT NOW, with exit code 4, when that is 1 GB or more (or a quarter of what the server allows, if that is less), or when the oldest change has waited an hour. Clients can still book, and there is time until the limit; but not until tomorrow.

1. If the reason above it in the status can be put right at once, do that. Run status again.
2. If not, take the copy away with the command status prints: `node scripts/database-copy/copy.js remove --leave=all`, with `--old-side-only` when the new database cannot be reached. The disk is free again. While the old system leads, nothing is lost: the new side gets everything again with `node scripts/database-copy/copy.js again`.
3. After the switch (`open` was run) the waiting changes are the only list of what came late: answer 15 first.

### 17. MISSING: what Razorpay held at the switch

Razorpay pays out some days after a client paid, and the old system never noted what it had paid out. So the new one counts from one amount: what Razorpay had collected at the moment of `open` and the bank did not have yet. Until it is there, "Still with Razorpay" and the balance sheet show no amount and say so. The site works without it.

1. On the night of the switch, when the old system is closed and before `open`, look up at Razorpay what is collected and not yet settled, before its fees (gross) and after its refunds. Write it down with the time.
   - **Add a payout that Razorpay has sent already** when it reaches the bank on the day of step 3 or later. Finance enters it then, and it is taken off the amount.
   - **Leave out what reaches the bank before that day**, so after an `open` past noon also what still arrives on the same day.
   - Example: `open` on 10 January at 23:00, so payouts count from 11 January. Razorpay shows 20,000 not yet settled. A payout of 9,000 left Razorpay on the 10th and is in the bank on the 11th: add it. One of 5,000 came into the bank on the 10th: leave it out. The amount is 29,000. On the 11th finance enters the 9,000, and 20,000 is left, as Razorpay shows.
2. `node scripts/database-copy/copy.js open --razorpay-holds=<rupees> --by=AB`, or afterwards `node scripts/database-copy/copy.js razorpay-holds <rupees> --by=AB`. Digits only, such as `41250.50`.
3. The command says from which day on Razorpay's payouts are taken off the amount: the day of `open` when that was before noon in India, else the day after.
4. Was it wrong? The same command again corrects it at once. The last person and time are kept, and the earlier amount is printed once.

Finance enters each payout's gross **before Razorpay's fee and after its refunds**: 10,000 paid and 400 refunded is a gross of 9,600. Koott takes the refunds off by itself, so with 10,000 the 400 would count twice.

### 18. Going back to the old system after the switch

Only when Koott decides to use the old system again. With the return feed (answer 21) the old side has what the site took.

**Before `open`:** no client has written anything.

1. `node scripts/wix-backup/new-load.js undo`. If it stops, use the other list below.
2. `node scripts/database-copy/back.js status` until it says ARRIVED, then `node scripts/database-copy/back.js end`.
3. `node scripts/production-upgrade/rules.js --off`, then `node scripts/database-copy/copy.js resume`. It refuses while loaded content still stands on the new side.
4. Let the old system write again: answer 22.

**Before `open`, when undo stopped:** the old side can be put right, the new one is not used any more.

1. `node scripts/database-copy/back.js end --leave`, then `node scripts/database-copy/back.js put-back`. The old side is right now. The rules stay as they are.
2. `node scripts/database-copy/copy.js remove --leave=all`. The first copy does not go on.
3. Let the old system write again (answer 22). Another try begins with a freshly made database, `koott_next`: "Another try" below.

**After `open`:**

1. `node scripts/database-copy/copy.js close`. The site cannot write from here on.
2. `node scripts/wix-backup/new-load.js undo`, while the feed still runs, so that the old system gets its own texts back. It puts back nothing when staff changed one of the loaded rows since, and names it: then step 5 does that.
3. `node scripts/database-copy/back.js status` until it says ARRIVED, then `node scripts/database-copy/back.js held`. Keep its list: staff deal with those by hand.
4. `node scripts/database-copy/back.js end --going-back`. It looks at every row once more and refuses while one is missing. Before it takes anything away it notes what the old side holds, so nothing that comes there later goes unseen. If it was cut off, run it again. It refuses while the site can still write here, also with `--leave`: `close` comes first. **Before you add `--leave`:** a row left behind that is different there, only there, or was deleted there, shuts this database for good. Another try then needs a freshly made one.
5. `node scripts/database-copy/copy.js remove`, before the old system takes its first booking. Otherwise the old database keeps every change for a copy that never comes, and its disk fills up.
6. Only when undo stopped: `node scripts/database-copy/back.js put-back`. It takes back on the old side what the load wrote and nobody changed since, and names the rest (exit code 1).
7. Let the old system write again: answer 22. First staff shut out the therapists that `held` named as switched off here: answer 21.

**The new database is then kept as it is:** it holds what the site took. `start`, `resume` and `again` refuse there from now on, also with `--old-system-leads-again`. For another try a fresh database is made beside it.

**Another try.** Before it `node scripts/database-copy/back.js end --going-back` (before the opening without that word) and `node scripts/database-copy/copy.js remove` have ended with 0 on the earlier database: once another one is in use, no command reaches the earlier one any more, and what is left of its copy fills the old side's disk. Then, on AWS, the user makes the database `koott_next` with one command, `node deploy/release/once.js make-next`, stores its name in the two addresses, and `node scripts/database-copy/copy.js start` begins as the first time. Every step in its order: `infra/README.md`, "Another try after a return". The earlier database is only read and stays: plans and coupons of the first try are there alone, and are entered again by hand where they are wanted. **There is one such try.** After a second return the command refuses, and a third needs the builder. On a Mac: `scripts/database-copy/nextDatabase.js`.

If `start` says that the database API reads another database: `rest/PGRST_DB_URI` still names the earlier one, or the database API was not started again since. The same place says what to do.

**When the old program does not start after all,** and nobody booked there, the new system can be used again, with a second way back. Put back the content load first (step 2 went through; with step 6 there is no second way):

1. Close the old side again: answer 22.
2. `node scripts/database-copy/backRights.js` if its login was taken away, and between hosted databases `node scripts/database-copy/senderLogin.js`. Then `node scripts/database-copy/back.js mark`. It looks at every row of the old side and refuses for good when anything was written there since step 4; `open` looks once more.
3. `node scripts/database-copy/back.js start`, `status` until it says ARRIVED, `node scripts/database-copy/copy.js open`. Then the content load again, not before: what it writes on the old side cannot be told from a booking there. Without `mark` it opens too, and says NO WAY BACK.

**When Koott never goes back** (after the 14 good days): `node scripts/database-copy/back.js end --never-going-back`. This is the other end: the new system stays the one in use, and nothing it takes reaches the old one from then on.

**When no return feed was ever marked** (`open` said NO WAY BACK):

1. `node scripts/database-copy/copy.js close`.
2. `node scripts/database-copy/copy.js resume --old-system-leads-again` names every row only the new side has or that is not the same, with counts. It changes nothing yet. Keep the list: staff enter those bookings and payments in the old system. A row named as not the same can also be one the old side changed since.
3. The same command with `--yes`. It prints the moment of `open` and the amount Razorpay held, and forgets both. The site's own rows still stand on the new side: `compare` names them. Once they are in the old system, take each away with `node scripts/database-copy/copy.js take-out`, which keeps it aside.
4. Let the old system write again (answer 22). If the copy was removed already, `node scripts/database-copy/copy.js again --old-system-leads-again` does the same as step 2, and with `--yes` it empties the copied tables.

Or keep the new database as it is: `close`, then `node scripts/database-copy/back.js end --going-back`. It compares, names what the old side lacks, and refuses while a row is not the same; with `--leave` it goes on when staff have the list.

**When status said LOST or GONE after the opening:** `close`, then `node scripts/database-copy/back.js end --going-back --leave`, which compares every row and names each one the old side does not have or has otherwise. Keep that list: afterwards no command knows it. Staff enter them in the old system. Go on with step 5 of the list for after `open`.

If the schema `production_upgrade`, or `taken_out` in it, was dropped already, call the builder.

### 19. `compare` says that it could not compare

It is not a difference, and not a sign that all is well. The last line says why:

- **A database could not be reached, or the login may not read a table:** answer 6, or the login named under "Where to begin".
- **A table or column nobody has answered for, one that is gone, or another type:** the old side has changed since the copy was built. A new column: answer 4. Anything else: call the builder.
- **The copy has stopped, is too far behind, or is lost; the first load is not done:** run status and follow its answer. Then compare again.
- **Stopped, and changed rows still wait:** `node scripts/database-copy/copy.js resume`, wait until status says HEALTHY, and compare again (at the switch: `stop` first).
- **An id is there more than once:** two rows of one table have the same id, on the side it names, so one of them could be a payment that counts twice. No command here repairs that. Call the builder.
- **Rows changed at every look:** somebody or something writes the same row all the time. Compare again at a quieter moment. If it names the same row each time, tell the builder.
- **It was interrupted:** run it again.

### 20. Is it a clean day?

Run `compare` once a day, without a table's name. `node scripts/database-copy/copy.js history` lists every such run with its answer, counts and time, and says how many clean days in a row there were until now.

A clean day has a comparison that said `match`, and none that said `differ`. A day with only `could not compare`, or without a run, is not clean and the count begins again. Days are India's.

**What the switch asks for** stands in the last line: `For the switch: CLEAN` or `NOT CLEAN`. No number of days is needed. Every whole comparison since the copy started must have said `match`, and no day in between may be without one that was finished. The day of the start may be without one. The line says on how many days it was so; whoever decides about the switch sees whether that is enough. On the night itself `node scripts/switch/night.js gates` compares once more, and that one must say `match` too. A whole comparison that says `differ` after that, in the same night, stops the step `compare` of `night.js`, whoever made it: after the repair a new one must be clean, and the CEO and founder decide whether the night goes on (`--decided-by=ceo-and-founder`). Going back and beginning the night again makes the rule above count for it: NOT CLEAN.

**In a switch night, from the step `mark` on,** the content load changes some tables of the new side. A whole comparison then says `differ`, and names only those tables: that is as it should be, nothing is repaired. The match of the step `compare` stays, and `history` counts such a run neither for nor against its day. After a `go-back` a day that has no other comparison needs one. A difference in any other table counts as always.

**NOT CLEAN stays,** also when the difference was repaired or the day is long over. First answer 13, and the builder finds out why. Only `node scripts/database-copy/copy.js again --yes` (production: also `--allow-production`) begins anew, until the step `mark` of the night. It empties the copied tables of the new side and copies everything again, and only what is compared after that counts. When `status` ends with 0: `node scripts/database-copy/copy.js fill-in`, then `node scripts/database-copy/copy.js compare`. After that one clean day is enough. At Amazon it is typed where `night.js` is typed, in the release's one-off task: `deploy/release/task.js copy again` takes only `--next`.

### 21. The return feed (`back.js`)

After the switch every change of the new database also goes to the old one, so that going back loses no booking. Between hosted databases a program of our own carries it, **the sender**: the task that runs `node scripts/database-copy/sender.js` inside the new database's network. It must run from `back.js start` until `back.js end`. On a Mac Postgres does that itself, and there is no sender. It signs in to the old database with a login of its own, `koott_sender`, which `node scripts/database-copy/senderLogin.js` makes before `back.js start` and `back.js end` takes away. The commands of `back.js` stand in the head of `scripts/database-copy/back.js`; each ends with 0 done, 1 not, 2 it could not run.

What `node scripts/database-copy/back.js status` says, with exit code 0 only for ARRIVED:

- **ARRIVED:** the old side has everything the new side had at this moment, but for what `held` names. If it also says that rows were passed over, the exit code is 1: `node scripts/database-copy/back.js held` says why, `node scripts/database-copy/back.js repair` tries them again.
- **MARKED, and not started:** `node scripts/database-copy/back.js start`.
- **BEHIND:** look again in a minute.
- **STOPPED:** somebody ran `stop`. `node scripts/database-copy/back.js start` goes on from there.
- **NOT CONNECTED, with NO SENDER RUNS:** see "When the sender stands still" below.
- **NOT CONNECTED** otherwise: the two databases do not reach each other, or one lets nobody in; behind it stands why, when the sender knows it. It goes on by itself when both are there. If the login `koott_back` was changed: `node scripts/database-copy/backRights.js`.
- **STOPPED AT A CHANGE:** the old side refuses a row, and everything after it waits. Status names the table, the row and why. Put it right on the new side or the old one if you can. If not: `node scripts/database-copy/back.js skip` lists the rows of that transaction and prints the command that passes over it. The others then go on, its good rows are brought one by one, and the refused one stays named until `repair` gets it through. If the reason is not known, skip nothing and call the builder.
- **LOST or GONE:** the old side misses changes for good, so there is no way back with the feed. `node scripts/database-copy/back.js end --leave` (after the opening with `--going-back`, or `--never-going-back` instead) frees the new server's disk and names the rows the old side does not have. Staff would enter those by hand on a way back.
- **ACT NOW:** the new server keeps too much for the old one. Put the reason right, or give the way back up with `node scripts/database-copy/back.js end --never-going-back`. When the old database is gone for good: `node scripts/database-copy/back.js end --new-side-only`, after the opening `node scripts/database-copy/back.js end --never-going-back --new-side-only`.

**When the sender stands still** (hosted databases only). The new database keeps every change meanwhile, but only up to a limit, and `status` says for how many hours that still is. In production the limit is 50 GB: more than two days, because Amazon's database writes about 18 GB a day even when nobody uses it. An email comes after 15 minutes without a sign that the sender gets on (`way-back-silent`), also after `back.js stop`, and another when half of the limit is full (`way-back-stands`), after about a day and a half; then there is still about as long. **When it is full, the way back is lost for good.** The new site goes on without any trouble: its database never fills up from this.

1. `node scripts/database-copy/back.js status`. **NO SENDER RUNS** says when it was last heard of and its last words. On AWS the service `koott-<env>-sender` starts it again by itself, after a while when it often ended. If none comes: ECS, that service, "Events" says why; put it right, then Update, "Force new deployment". It may be started at any time: it asks the old side what became of its last transaction, so nothing is missing and nothing comes twice.
2. **"The sender runs, and tries again every few seconds"**, with a reason: put the reason right (the old database is off, takes no writes, or refuses the login). Nothing else is needed. When a line only hangs, the reason stands there after one to two minutes; until then status says BEHIND.
3. **"Nobody can say whether the old side has the transaction"**, or **"The old database is not the one the feed was started with, or it was restored since":** the sender has stopped on purpose and stops again each time it is started. Do not delete anything. Call the builder.
4. **"Another sender reads the feed":** two were started. The second one ended by itself; there is nothing to do. On AWS that happens only when somebody started one by hand beside the service: never do that.
5. **"this session of koott_sender has links and triggers on"**: Supabase's pooler gave it a session from before the login was made. It ends that one and takes another; the line comes a few times at most. If it goes on: `node scripts/database-copy/senderLogin.js`, which may always be run again.
6. **"the sender cannot write on the old side"**, from `back.js start`: nothing was begun. `node scripts/database-copy/senderLogin.js`, then `back.js start`. When it says the login **holds more than the sender needs**, it names what. Somebody gave it that, or made a login of that name by hand: find out who. Then `senderLogin.js --away`, and make it again. Neither command accepts it as it is.

**The login `koott_sender`** may read and write in the feed's tables, also while the old database is closed for everybody else. So it must go when the way back ends: `back.js end` does it. After `back.js end --new-side-only`, or when no way back was ever started: `node scripts/database-copy/senderLogin.js --away`. If that says the login is signed in although `back.js status` says NO FEED, add `--also-open`. **"The login can no longer sign in or write; it stands there because it owns …"**, from `back.js end` or `--away`: it is shut out, nothing more can come from it, and the way back is ended all the same. The sender itself makes nothing, so somebody else used the login: find out who. The line gives the three statements that finish it. To change its password: store the new address, run `senderLogin.js`, then start the sender's task anew.

The sender's own log has a line at least every 5 minutes, also when there is nothing to send. No line for 10 minutes: it does not run, or it hangs. Stop its task (that takes at most 20 seconds); the service starts the next one. To keep it from sending: `back.js stop`, not by stopping the task.

Never start the sender from a Mac against the hosted databases while its task runs.

**What the old side never gets**, and `held` lists by table and id:

- **Passwords.** A password set on the new site does not open the old one: the earlier one does, or none. After a way back a client uses "forgot password"; that is for clients only, so a therapist or a member of staff gets a new one from an admin there. A new account has none there.
- **Therapists who are switched off here** (offboarded). The old system has no such mark, so a password that opened it still does, and its site goes on offering them. **The first thing once the old system takes writes again:** staff open each one named there, on the old admin page "Wix therapists" with "Edit Profile". They put an address of Koott's own in the email field, so that nobody signs in with the therapist's, and under "Reset Password" a new password that nobody is given. They also see to it that no free time is left. Do not delete the therapist: that takes the packages away too.
- **Clients who want no reminders** by WhatsApp or email. The old system reminds everybody: tell them, or call before a session.
- **Accounts with a role the old system does not know** (operations, hr, marketing, staff). While the feed is there, an account the old system knows cannot be given such a role: koott-b answers that the role is kept for now.
- **Tables and columns the old system does not have**, with the number of rows, such as `payments.discount_amount`: the old side has the amount that was paid, and not why it is lower. Values that were worked out from the old row at first stand in one line of their own.
- **A payment whose Razorpay number has no place there**, because staff had written something else in `provider_payment_id`. Write the number down: a refund needs it.

**Good to know**

- `node scripts/production-upgrade/check.js` runs **before** `back.js mark`. While the feed exists it names the feed's own triggers and rules, about 79 problems, and none of them is a fault. After `back.js end` it passes again.
- `mark` comes before the content load and refuses after it. Then: `node scripts/wix-backup/new-load.js undo`, `node scripts/database-copy/copy.js compare`, `node scripts/database-copy/back.js mark`, and the load again.
- A payment's Razorpay number stands on the old side in `provider_payment_id`, where staff read it to refund at Razorpay. The old program never sends a refund itself.
- **Psychiatrists' prices typed on the new site** go back as packages: 15 minutes, 30 minutes, and bundles of 15 minutes. After a return the old site offers clients the new bundles **and the packages that were switched off**, because its booking page does not look at that switch. Nobody has to switch anything on for clients. Staff look at each psychiatrist's packages there and take out what should not be sold, but never one a client still has sessions of. When staff book a package by hand there, a switched-off one is not found by its kind. The two prices kept with the therapist have no place on the old side: `held` names those columns.
- Times come back as `10:30:00`, also where the old side had `10:30`. The old system's check before a client books looks for `10:30:00`, so that is right. Only its warning of a double manual booking looks for `10:30` and misses such a session: look at the calendar before entering one by hand.
- Before the opening the first copy goes on afterwards, and brings what `put-back` or `repair` wrote by hand to the new side again. For a therapist that can bring an old password along: close the known passwords once more before the next `open`.

### 22. Closing the old database for writing, and opening it again

`default_transaction_read_only` alone does **not** close it: the old system's API asks for writing at each request, and a booking is saved all the same. Closed means two locks: that setting, and no right to write in any table of `public` for anybody but the owner of the tables, also not through a view, a routine or a trigger of another schema. No program does this. It prints the lines, and a person pastes them, with the user's own yes for that day.

**Days before**, with the user's yes: `node scripts/switch/old-side.js look --allow-production`. It then only reads, in a transaction that can only read, and tries nothing. The exit code is 1, because nothing is closed yet. It also tells the Postgres version, Supabase's settings about rights, who owns the tables, what `postgres` may do for the sender's own login, and which other logins may write. `UNKNOWN` means not known, never good: tell the builder. The same for a login marked `NOT KNOWN`. It names what `WILL STAND IN THE WAY`, and `lines` refuses on the night for the same things. What to do with each:

- **A login that may act as `postgres`, such as `cli_login_postgres`:** Supabase's command line makes that one when somebody uses it on this project without the database password. `postgres` can neither take it away nor drop it. The person who owns the Supabase account removes it with Supabase's own service: `DELETE https://api.supabase.com/v1/projects/<project>/cli/login-role`, with an access token of that account (Supabase's help page: "Permission denied when deleting the cli_login_postgres role"). After that nobody uses that command line on this project until the switch is over, because it makes the login again. Another such login: Supabase's support.
- **A view, a routine or a trigger of another schema, another login that may write by itself, or a right `postgres` may not take away:** call the builder. It was not there when this was written.

**To close:**

1. `node scripts/switch/old-side.js lines --keep=s3:file-copy-reports/<name> --files-go-on --allow-production` saves what opens the database again in one file, and prints the block CLOSE, last and alone. Both come from the rights as they are at that moment, so do it the same night. Exit code 1: it names why, nothing was saved, and there is nothing to paste.
2. `node scripts/switch/old-side.js show open --keep=s3:file-copy-reports/<name> --allow-production` prints the block that opens again. Keep it in Supabase's SQL window too, as a snippet of its own. Then the way back needs neither this computer nor Amazon. It holds no password.
3. `node scripts/switch/old-side.js show close --keep=s3:file-copy-reports/<name> --allow-production` prints the block CLOSE once more, because the one that OPENS was the last on the screen. Its first line must begin with `-- CLOSES`. Paste it, all of it, and run it once. **"Success" in the window proves nothing, only `look` does.** It is all or nothing: a part of it changes nothing. Most parts are an error, but **without its last two lines the block reports success and changes nothing**. Whole, it answers with a row that begins `Nothing is proved yet`. After an error run `rollback;`, paste it again, and if it says the same, call the builder.
4. `node scripts/switch/old-side.js look --allow-production`: exit code 0 and `CLOSED`. 1 says what is still open; 2 says that nothing is known. When it says `ONLY ONE OF THE TWO LOCKS IS ON`: paste the block once more. Still the same: call the builder. A table that Supabase itself made after the closing brings its own rights, and no pasting takes those away.
   When it says **`Signed in as koott_sender, and may write`**, it lists each session with its address, its program and since when: Postgres cannot tell the sender from somebody else who has its password. That is right only between `back.js start` and `back.js end`, and only for the sender: one session, for a moment two. While one is signed in, look asks the new database whether a way back runs, so `DATABASE_URL` must be set too. If none runs, or it cannot be known, the exit code is 1. A session that is not yours: `node scripts/database-copy/senderLogin.js --away --also-open --allow-production` shuts the login out and ends its sessions; then call the builder.

The lock works at once, also in sessions that are open, so none has to be ended for it. Two things to know:

- A transaction that wrote before is still completed. `look` names it until it is done, and what it wrote waits in the copy: `open` names it (answer 14).
- A session with the login `postgres` that began before the closing can still write. `look` names the sessions of that login (`Open now with the login that may still write`). End what is not yours, with the line it prints.

The copy, the return feed and its sender go on: they read, or write as the owner of the tables.

**Files.** `--files-go-on` puts the setting on the two logins that could write in the tables, `postgres` and `authenticator`. Bookings are closed just the same; the old system could still save a file, but no row that names it. Without that word the setting is on the whole database, and Supabase Storage refuses every new file too as soon as it connects anew, because its list of files is in that database. New files then wait for repair, and a return lacks them. Supabase does not let us leave only Storage out.

**To open again**, as the last step of a return and before the old program is started:

1. `node scripts/switch/old-side.js show open --keep=s3:file-copy-reports/<name> --allow-production`, or the snippet. Paste it and run it once.
2. `node scripts/switch/old-side.js same --keep=s3:file-copy-reports/<name> --allow-production`: exit code 0 and `THE SAME`. Otherwise it names each right that is missing or new. A table that was dropped since the closing stops nothing: it is named as `GONE`.
3. Only when it was closed without `--files-go-on`: Supabase Storage still refuses files until it connects anew. Paste `select pg_terminate_backend(pid) from pg_stat_activity where usename = 'supabase_storage_admin';`.
4. Only then start the old program. It writes in its first seconds (it frees held slots and closes old payments), and its jobs would fail on a closed database.

**When neither the file nor the snippet is there any more:** these lines give Supabase's usual rights to write. **Whether this database had just those is not known until `look` ran on it, days before:** its line `The lines for a lost file … would give back` says so. Write that answer down. Paste them as `postgres`:

```sql
begin read write;
grant insert, update, delete, truncate on all tables in schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant insert, update, delete, truncate on tables to anon, authenticated, service_role;
alter database postgres reset default_transaction_read_only;
alter role postgres reset default_transaction_read_only;
alter role authenticator reset default_transaction_read_only;
commit;
```

Then `node scripts/switch/old-side.js look --allow-production`: exit code 1 and `neither of the two locks is on, as on every day before the closing`. `same` cannot be asked without the file. A right that was narrower than usual, one of another login, or a function that writes as its owner is then not as it was: call the builder.

## What these commands do not notice, or do slowly

- `status` says HEALTHY also with a login in `OLD_DATABASE_URL` that sees no rows of the old database. `compare` says `could not compare` with such a login. So "done" is always both.
- A transaction of the old side with very many changes takes time: with 50,000 of them `status` needs about 14 seconds and `skip` about 39, and `skip` prints a line for each.
- **Keep the setting `pg_stat_statements.track` at `top`** on the new server (RDS: parameter group). With `all`, one statement that holds the copy's password is kept in that list.

## When to call the builder

When an answer says so, when a command says something that is not on this page, or when the same answer did not help twice. Until then nothing gets worse, as long as status does not say ACT NOW.
