# Koott's set-up on AWS, as code

Staging (the beta) and production, written with AWS CDK in JavaScript (stories 9.1 and 10.2). What of it exists in AWS stands in CloudFormation, not here; `cdk diff` says what a deploy would change.
A release never uses this folder: it only changes which version runs (`deploy/release/`). A change of the set-up is made by a person, with their own sign-in.

## Check it

```
cd infra
npm ci          # once
npm run check   # about 15 seconds; no network, no sign-in, no account number
```

It builds both environments in every position of their settings, compares them where both are built alike (one may have its addresses on and the other not yet), holds the finished templates against lists of what is allowed (`checks/lists.js`, `checks/rights.js`), against the values that must stand in them (`checks/expected.js`, written by hand: whoever changes a value in `lib` changes it there too) and against the rules (`checks/rules.js`), opens every door on purpose to see that its rule notices (`checks/openings.js`), and runs Amazon's own list of good practice. Warnings that are accepted stand in `checks/accepted.js`, each with its reason.

What is not on a list is an error. So a new kind of part, a new right of a role or a new output is added in `lib/` **and** in the list, and whoever adds it says with that that it opens nothing.

Only the program `cdk` itself looks for a sign-in. The check takes that away from it. **Any other `cdk` command does not**: it uses the sign-in of whoever starts it.

## Where things are

| File | What |
|---|---|
| `settings/staging.json`, `settings/production.json` | everything the two may differ in; what each value means is in `settings/index.js` |
| `lib/parts.js` | the names, the doors, what each task may do, the alarms |
| `lib/<stack>.js` | one file for each stack |
| `cost/README.md` | what it costs a month; after a change: `npm run --silent cost > cost/README.md` |

| Stack | Holds |
|---|---|
| `koott-account` | once for both: the image stores, GitHub as a sign-in, the budget of the whole account |
| `koott-<env>-budget` | the budget of this environment. Free, and before the first part that costs money |
| `koott-<env>-network` | the network and who may speak to whom |
| `koott-<env>-data` | the database, the files, the key of the secrets. Stays when the stack goes |
| `koott-<env>-services` | the site, the API, the jobs, PostgREST, the one-off task, the load balancer; with `returnFeed` also the sender of the way back |
| `koott-<env>-limit` | the flood limit, in us-east-1; only with `floodLimit` |
| `koott-<env>-front` | CloudFront |
| `koott-<env>-front-log` | its log, in us-east-1: AWS takes it nowhere else |
| `koott-<env>-watch` | the alarms; with `databaseCopy` also the look at the copy every 5 minutes and the comparison each night |
| `koott-<env>-access` | the two roles of a release, and the right to read the reports of the file copy, attached to nobody |

The names of the parts in the code are their identity. A renamed part is replaced: a database with a new name is an empty database.

## What a person gives when deploying

Never written into this folder: the repository is public. Given as `--parameters <stack>:<name>=<value>`; AWS remembers them for the next time.

| Value | Stack | What, and where to find it |
|---|---|---|
| `AccountDollars` | account | what the whole account may cost a month before the warnings come |
| `AlarmEmail`, `SecondAlarmEmail` | account, budget, watch | the two addresses that alarms and budget warnings go to; they must differ. For the alarms AWS sends each a mail first that has to be confirmed |
| `CloudFrontList` | network | the id of Amazon's list `com.amazonaws.global.cloudfront.origin-facing` in Mumbai: console, VPC, Managed prefix lists |
| `WhatsAppNumber` | services | AWS's id of the sending number, without `phone-number-id-`. Left out: nobody may send |
| `DatabaseReady` | services | `yes` once the new database has its logins (step 7). Left out: `no`, and the database API stays off |
| `SenderImage` | services | the fingerprint of the koott-b image that the sender of the way back runs, `sha256:…`; only with `returnFeed`, how to get it stands there. Left out: `none`, and no sender runs |
| `BalancerCertificate` | services | certificate in Mumbai for the addresses of the site and the API; only with `namesOn` |
| `FrontCertificate` | front | certificate in us-east-1 for all addresses, also the ones that lead on; only with `namesOn` |
| `SitePasswordHash` | front | the fingerprint of the beta's shared password, only with `sitePassword`; how to get it stands there. Left out: `none`, and nobody gets in |
| `FrontLimit` | front | the output `LimitArn` of the stack limit; only with `floodLimit` |
| `SiteFrontId`, `ApiFrontId` | front-log | the outputs `SiteId` and `ApiId` of the stack front |
| `BudgetDollars` | budget | what this environment may cost a month before the warnings come |
| `RepositoryId` | access | GitHub's number of koott-b, so that another repository of the same name gets nothing: `https://api.github.com/repos/Koott-Tech/koott-b`, the first `id`. It also stands in the `sub` that the two roles ask for; the owner's number beside it is fixed in `lib/access.js` |

## Setting it up, by hand and in this order

None of it is part of the check. Every `cdk` command here has this form, from the folder `infra/`:

```
npx cdk diff   <stack> -c environment=staging --exclusively
npx cdk deploy <stack> -c environment=staging --exclusively --parameters <stack>:<name>=<value>
```

Always `diff` first, one stack at a time, never `--all`. The **first** deploy of each stack with `--no-rollback`: "What stays when data goes" says why. If a deploy fails half way, put the cause right and give the same command again.

1. `cdk bootstrap` for Mumbai and for us-east-1. It makes wide roles for the person who deploys. No role in this folder can take them on.
2. In Parameter Store, three plain texts with the value `none`: `/koott/<env>/running/api`, `…/jobs`, `…/site`. Each release writes its version over them. The set-up reads them, so a change here leaves what runs alone.
3. Deploy `koott-account` and `koott-<env>-budget`, and look in the billing console, Budgets, that both are there with the right addresses. Only then what costs money: `koott-<env>-network`, `koott-<env>-data`, and `koott-<env>-services` without `DatabaseReady`. The one-off tasks of step 7 live in services, so it goes up before the database is made; until step 7 it starts nothing, and costs the load balancer alone. The database may be stopped meanwhile.
4. Deploy the stack limit if `floodLimit` is on, then front, front-log and access. With `sitePassword` the front lets nobody in yet.
5. Store the settings. On the beta `node scripts/beta/settings.js write` makes and stores all of them from the outputs of data, services and front, and `… type <NAME>` asks for those that only the user has. `… testers` shows 20 made-up numbers and one code, with which new people make test bookings on the beta (`… testers --new-code` makes another code, for the next release); no other command shows them. In production the user does it, with `node scripts/production/settings.js <command> --allow-production`: `write` makes and stores our own, `ask` asks for each value that only the user or the team has, without showing it (`type <NAME>` for one, also to replace it), `check` names what is missing, and `list` shows the values for GitHub's environment `production-prepare`. Nothing is taken over from the beta, and a second `write` moves neither the name of the database nor a switch. **Is another profile signed in than `default`, `AWS_PROFILE=<the profile that is signed in>` goes in front of every command in this file** that asks AWS, the beta's too: `AWS_PROFILE=<…> node scripts/beta/settings.js write`. What they store:
   - **Every secret as SecureString with the key `alias/koott-<env>`**, never with Amazon's own key.
   - `/koott/<env>/api/`: `DATABASE_API_URL` is the output `DatabaseApi`, `S3_PRIVATE_BUCKET` and `S3_PUBLIC_BUCKET` are outputs of data
   - `/koott/<env>/rest/`: `PGRST_DB_URI` and `PGRST_JWT_SECRET`
   - `/koott/<env>/site/`: `SITE_CALL_SECRET`, `CONTACT_RELAY_SECRET`, `REVALIDATE_SECRET`
   - `/koott/<env>/release/`: `site-address` and `api-address` with `https://`, `site-front` and `api-front` (the outputs `SiteAddress` and `ApiAddress` of front), `database-copy` (`off`, or `on` while the copy runs). `task-network` is there already: the set-up writes it
   - Pairs that must be the same: the site's three secrets and the API's `SITE_CALL_SECRET`, `CONTACT_RELAY_SECRET` and `FRONTEND_REVALIDATE_SECRET`; the password in `DATABASE_URL` and `DB_OWNER_PASSWORD`; the one in `PGRST_DB_URI` and `DB_AUTHENTICATOR_PASSWORD`.
   - A password inside an address is percent-encoded (`encodeURIComponent`). On its own, as in `DB_OWNER_PASSWORD`, it is not.
   - With `sitePassword`: give front its fingerprint now ("Settings that need more than a deploy").
6. Put the first images into koott-b's store: `node deploy/release/once.js images --target <env> --commit <commit>`. They are named `first-<commit>` and, on the beta, `fill-<commit>`. Never the plain commit: its release would refuse an image that no plan made.
7. Make the new database. `deploy/release/once.js` runs each part as a one-off task inside the network, because the database has no other way in. **These are the beta's steps; production has its own order, "The database production is copied into" below.** Its role `OnceStart` alone may read `/koott/<env>/bootstrap/` and, on the beta, `/koott/<env>/fill/`; no app and no release may. Of `/koott/<env>/task/` it reads `BACK_LOGIN_URL` and nothing else. **Never give a password as an override of the container's settings, and never write it into a task definition**: both stay readable in AWS for whoever may look at tasks. The database has to be awake.
   1. Store three SecureStrings with the key `alias/koott-<env>` under `/koott/<env>/bootstrap/`: `ADMIN_DATABASE_URL` (the admin's password is made by AWS and kept in Secrets Manager), `DB_OWNER_PASSWORD` and `DB_AUTHENTICATOR_PASSWORD`. On the beta `scripts/beta/settings.js bootstrap` does it.
   2. `once.js bootstrap --target <env> --commit <commit>`.
   3. Delete the three parameters (the last lines of `once.js` name what is still there), and have Secrets Manager change the admin's password at once.
   4. Deploy services again with `DatabaseReady=yes`. The database API starts.
   5. `once.js migrate`, with the same words. Later each release migrates, and this one refuses.
   6. The beta only: upload the files from the Mac, `node scripts/wix-backup/import-files.js upload --target staging`, then `once.js fill`. It ends with 2 before the first release: the database is filled, and there was no site to tell.
8. Deploy watch. Confirm the mail for the alarms, at both addresses. Until the first good release nothing runs, and silence counts as a problem: mute them ("Sleeping", the first command), and switch them on after it.
9. Billing console, Cost allocation tags: switch on `koott:environment`. **Without it the budget of each environment sees nothing and never warns.** It can take a day to appear. A budget counts what is used, also while AWS credits pay for it. Billing console, Credits: look that the credits are on this very account, and write down until when they are good and which services they pay for. Figures of a budget are hours late, and a budget warns: it does not stop spending.
10. GitHub. The user does this alone, in their own browser. The roles trust the workflow as it stands on `staging`, so whoever can write to that branch can change what a release does. Releases to the beta and to production go from `staging` alone; `hari-dev` stays the branch the user works on. A commit is on `hari-dev` first, and when its checks are green the same commit goes to `staging` (`deploy/release/README.md`, "On AWS"). **With one person, a stolen GitHub sign-in is enough to bring a change live**; the rules below keep everybody else out, not somebody who has that sign-in.
    1. **Two-step sign-in** on the user's GitHub account, with a passkey or an authenticator app and not with SMS. Then the organization, Settings, "Authentication security", "Require two-factor authentication for everyone in your organization". GitHub removes outside collaborators who have none, so look at the list of people first.
    2. **Who is an administrator:** only the user, in the organization (owners) and in both repositories. GitHub lets a role or a team past a rule, not one person by name, and an administrator can also change the rules.
    3. koott-b, and the same in koott-f, because its `staging` goes live too: Settings, Rulesets, "New ruleset", "New branch ruleset", target `staging`, enforcement "Active". Two of them, because whoever may go past a ruleset goes past all of its rules, and two add up:
       - "staging: stays": "Restrict deletions" and "Block force pushes". **Nobody** on the bypass list, so it holds for administrators too.
       - "staging: who may change it": "Restrict updates". On the bypass list the administrators' role alone, "Always allow". So the user alone brings a commit to `staging`, by a push and never with the merge button: that would make a new commit, which GitHub never checked, and a release refuses it.
    4. **Try it once**, with a second account that may write, before the first release: it cannot push to `staging`, and it cannot merge a pull request into it either. GitHub's documentation says the first and is silent about the second. If merging works, the bypass list alone is not enough: then `staging` also needs a code owner's review.
    5. koott-b, Settings, Environments: `staging`, `production`, `staging-prepare` and `production-prepare`, each for the branch `staging` only. For `production` also (the beta releases itself, `deploy/release/README.md`): a required reviewer, "Allow administrators to bypass" off, and "Prevent self-review" off as long as one person starts and approves.

    No required review on `staging` as long as the user is alone: GitHub lets nobody approve their own pull request. **When a second person comes**, the required review and the rule of two for releases are switched on together: `deploy/release/README.md`, "One person or two".
11. Last: the variable `RELEASES_SET_UP` with the value `staging`, later `staging production`. Before it, the release does nothing. A release is started on the branch `staging`; from another one AWS refuses it.
12. The web addresses: `namesOn`, below. The DNS lines come last, once the pages answer on CloudFront's own addresses.

## The database production is copied into

In production it takes the place of step 7. The database begins as production's own structure, empty, and the order cannot be turned round. All of it before the first release: afterwards `once.js` refuses all but `bootstrap-fresh`, `migrate-fresh` and `emails`, which do not touch `koott`, `back-rights` and `back-rights-away`, which change a login and no table, and `make-next`, which only reads `koott`, because a release changes the database from then on. Nothing of the set-up is deployed for it but `DatabaseReady` at the end, and it costs nothing more.

**What is stored, by whom, and when it goes.** The user stores it with `node scripts/production/settings.js <command> --allow-production`, and deletes it in the console, Parameter Store: `bootstrap` just before step 1 (all three under `bootstrap/`), `admin` when the admin's address is needed once more, `fresh-database` before step 7; for the copy, before a release, `old-database` and then `copy-login`. `task/BACK_LOGIN_URL` and `task/SENDER_LOGIN_URL` are stored in the console, as SecureString with the key `alias/koott-production`. Nothing of it is ever typed into a command or a task.

| Parameter under `/koott/production/` | Stored | Read by | Deleted |
|---|---|---|---|
| `bootstrap/DB_OWNER_PASSWORD`, `bootstrap/DB_AUTHENTICATOR_PASSWORD` | just before `bootstrap` | `OnceStart` alone | as soon as `bootstrap` has ended with 0 |
| `bootstrap/ADMIN_DATABASE_URL`: the admin's login, which AWS keeps in Secrets Manager, at `…:5432/postgres?` and the end that "The certificate of the database" gives | just before `bootstrap` | `OnceStart` alone | as soon as `rights` has ended with 0. **At once afterwards** Secrets Manager changes the admin's password. Stored once more only to make a lost `koott_fresh` again (below), and deleted as soon as `bootstrap-fresh` has ended with 0; and for `back-rights`, `back-rights-away` and `make-next` in the same way |
| `task/BACK_LOGIN_URL`: the new database with the login `koott_back` and a new password of 16 or more characters, `postgresql://koott_back:…@…:5432/koott?` and the same end | before `back-rights` | `OnceStart`, `TaskStart`, a release, the sender of the way back | after `back-rights-away` |
| `api/DATABASE_URL`: the login `koott_owner`, database `koott` (for another try after a return `koott_next`, below) | step 5 | whatever runs koott-b | stays |
| `task/FRESH_DATABASE_URL`: the same as `api/DATABASE_URL`, but for the database's name, `koott_fresh` | before `migrate-fresh` | what starts one-off tasks (`TaskStart`), and a release | when the copy has been removed for good, after the switch: the user, see below |

Each command with `--target production --commit <commit> --allow-production`, by the user, one after the other, and the next one only when this one ended with exit code 0:

1. `once.js bootstrap`: the logins and the empty database `koott`. Then delete the two passwords.
2. `once.js bootstrap-fresh`: a second one, `koott_fresh`, only to measure against. It never holds a row, and stays.
3. `once.js rebuild`: production's structure, empty.
4. `once.js upgrade`: what the migrations need changed in it.
5. `once.js rights`: two rights for the copy. The last command that needs the admin. `rebuild` and `upgrade` work with the login `koott_owner`. Then delete `ADMIN_DATABASE_URL` and have the password changed.
6. `once.js migrate`: every migration.
7. `once.js migrate-fresh`: the same files alone, in `koott_fresh`.
8. `once.js check`: is every difference from production answered.
9. Look in Parameter Store that nothing stands under `/koott/production/bootstrap/`. It has to be empty before the first release. A release cannot look there: its role may not even list those names, on purpose. The last lines of `once.js` name what is left.
10. Deploy services again with `DatabaseReady=yes`.

A first release that comes before `rebuild` and `upgrade` stops at its database changes: in production `migrate.js` refuses an empty `koott` that `upgrade` did not make ready.

`once.js` starts nothing when a release was there (but `bootstrap-fresh`, `migrate-fresh`, `back-rights`, `back-rights-away`, `make-next` and `emails`), when `release/database-copy` is `on` (but for the first four of those, `emails`, `rights`, the check and the copy itself), when another one-off task or a release is at work, or when a login is stored as plain text. The commands look at the database themselves: `rebuild` refuses one that has a table, `upgrade` one that holds a row or has another structure, both one that says it is another environment's (`utils/databaseMark.js`), and `migrate` in production one that `upgrade` did not make ready.

**The copy** (`scripts/database-copy/copy.js`) begins after the first release, as the setting `databaseCopy` below says, and then runs as the release's own one-off task, started with `deploy/release/task.js` ("One command inside Amazon, after a release"). That first release, and each one until the opening, passes without therapists and posts and warns of it; so on switch night `node scripts/release-task.js shown`, as a one-off task after the web addresses have moved, has to end with 0 before bookings open. If it has to begin earlier, or be tried: store `OLD_DATABASE_URL`, `COPY_LOGIN_URL` and `FRESH_DATABASE_URL` under `task/`, switch `databaseCopyWayOut` on, set `release/database-copy` to `on`, and then `once.js copy start`, `copy status`, `copy compare`, `copy repair <table> <id>`; `copy stop` and `copy remove` take it back. These tasks start with the role of every other one-off task, which reads that place already; no role was given more for it.

**Releases between the preparation and the night** bring `koott_fresh` along by themselves: with `task/FRESH_DATABASE_URL` stored, the release's own step "The database changes" (`scripts/migrate.js`) applies every new file there first and then in `koott`. So `check.js` and `copy.js start` find both alike, and nobody has to remember anything. When `koott_fresh` cannot be brought up, see below. After a release `once.js` starts nothing any more but `bootstrap-fresh`, `migrate-fresh`, `back-rights`, `back-rights-away`, `make-next` and `emails`; `check.js` and `copy.js` then run as the release's own one-off task, `koott-production-task`.

**When `koott_fresh` is broken** (gone, not reachable, locked, or a file fails there), what a release does depends on one row in `koott`, `public.old_system_handover`, which `copy.js open` writes and a return to the old system deletes:

| The row | The release |
|---|---|
| is not there, or the table is not there or cannot be read: the site was not opened here | takes `koott_fresh` first and stops at its fault, before `koott` is changed |
| the same, and a person chose a role at `fresh_may_wait` when starting the release | takes `koott` first, goes on, and says loudly that `koott_fresh` is behind |
| is there: the site was opened | the same, without anybody choosing. `koott_fresh` gets 2 minutes at most |

What the user does:

1. Reads why in CloudWatch, `/koott/production/task`; the page of the release names the task. A wrong address: store `task/FRESH_DATABASE_URL` again (SecureString). Another program at work in `koott_fresh`: wait for it.
2. Before the opening, with the fault gone: a new release. It brings `koott_fresh` along.
3. After a release that went on without it: the command that its page and its record name, `once.js migrate-fresh` with the commit of that release. It ends with exit code 0.
4. Does the release have to go out before that is done: start it with a role at `fresh_may_wait`. This is also the way when the site is live without `copy.js open`, or on a restored backup: both have no row. Until `koott_fresh` is brought up, `copy.js start` refuses.
5. Is the database `koott_fresh` itself gone: it holds no row, so nothing is lost. The user makes it again, before the opening, after it, and while the copy runs; `koott` is not touched. Store `bootstrap/ADMIN_DATABASE_URL` as in the table above. Then, both with the commit of the release whose changes went into `koott` last (another one is refused, and the right one named): `once.js bootstrap-fresh`, and once that ended with 0 delete the address and have the password changed, as its last line says. Then `once.js migrate-fresh`. After the opening there is no hurry: releases go on without it, and only `copy.js again` needs it. A `koott_fresh` that is still there but beyond repair has to be dropped first, and no command here drops a database: ask whoever keeps the set-up. When the copy is gone for good: delete the parameter, as the next paragraph says.

**`task/FRESH_DATABASE_URL` stays until the copy has been removed for good**: `copy.js remove` has ended with 0 after the switch, and nobody can want `copy.js start` or `copy.js again` any more, so not before the way back to the old system is closed. Then the user deletes it in the console, with `OLD_DATABASE_URL` and `COPY_LOGIN_URL`. Deleted too early, releases leave `koott_fresh` behind and `copy.js start` refuses; stored again, the next release brings it up. The database `koott_fresh` itself may stay, it is empty. Whoever drops it deletes the address first, or the next release stops.

## One command inside Amazon, after a release

The database can only be reached from inside. `node deploy/release/task.js <word> --target staging|production [--allow-production]` starts one command of a fixed list there, on the Mac, with the sign-in of the person who works. It takes the task definition of the last good release (its image, settings and rights), changes none, shows what the command says and ends with its exit code. It starts nothing beside a release, `once.js` or another one-off task.

**`once.js copy …` or this?** Before the first release `once.js`, from then on `task.js`. Each refuses the other's time and names the other.

| Word | Good | Changes something | Step of 10.4 |
|---|---|---|---|
| `opened` | in production before the opening `NEVER OPENED`; on the beta always `NOT KNOWN` with exit code 1 | no | after the first release |
| `times` | `All N times are kept whole.`, N above 0 | no | 17 |
| `copy status` | `NO COPY`, later `HEALTHY` | no | 18, 22 |
| `copy start` | `The copy has started: 37 tables.` | **the live database**: a list of tables, a mark, a login | 18 |
| `copy fill-in` | `Filled in …` or `Nothing was missing.` | the new database | 19 |
| `copy compare` | `match: N rows in 37 table(s), every value.` | only notes its answer in the new database | 19 |
| `copy history` | `For the switch: CLEAN. …`, with the number of days. The switch asks for no number: every whole comparison since the copy started is clean, no day in between is without one, and a fresh one on the night is clean | no | 22 |
| `copy remove`, also `--leave=<n>` or `--leave=all` | `Removed, and looked at again` | **the live database**: takes the three away | "How to undo it" |
| `shown` | `The site shows therapists and posts.` Before the web addresses have moved it cannot look (2) | no | switch night |
| `knows <table.column>`, `knows function:<name>` (or `knows 'name()'`, with the quotes) | `The database API knows …` | no | |
| `staff-list` | `present` with the number of all people of the old staff list, 0 in the three lines below it. On the beta 1: its staff are made up. It needs koott-b with its whole git history on this Mac; the task gets employee ids and short digests, no name and no address | no | after `copy fill-in` |
| `reports-waiting` | `0 with a due date.` Otherwise (1) each waiting report by its number, 100 at most: they go to staff once the jobs run | no | before the jobs start |
| `tied-logins` | `Therapists tied to a login of another role: N`, any N | no | after `copy fill-in` |
| `last` | how the last one goes on, or ended | no | after any of them |

- In production each needs `--allow-production`, and `copy start`, `copy fill-in` and `copy remove` ask for a word that a person types in the Terminal. A script or a pipe cannot answer.
- Ctrl-C, a closed lid or the end of the waiting stop only the watching. `last` shows how it went on. AWS forgets a task about an hour after its end; if nobody watched the end, `last` then has the log and no exit code.
- Exit code 8: nothing ran. 9: not known whether it started, what it did or how it ended, or it still runs: look before you start it again. All others are the command's own; for `copy status` 4 is ACT NOW.
- Everything else of `copy.js` (`stop`, `resume`, `repair`, `skip` …) is not on the list, and is started in the console.
- **Rights:** the sign-in that deploys this set-up has them. The set-up makes no role for a person. A narrower sign-in would need `ecs:RunTask` on `task-definition/koott-<env>-task:*`, `ecs:ListTasks`, `ecs:DescribeTasks`, `ecs:DescribeTaskDefinition`, `iam:PassRole` on `TaskStart` and `TaskRole` for `ecs-tasks.amazonaws.com`, `logs:FilterLogEvents` on `/koott/<env>/task`, `ssm:GetParametersByPath` on `release` and `running`, and `s3:ListBucket`, `s3:GetObject`, `s3:PutObject` on `koott-<env>-releases` (it notes each start there, under `tasks/`).

**The trial of the copy on the beta: `--next`.** With it the copy goes into `koott_next`, on the same server, while the API, the jobs and the database API stay on `koott`. Never in production.

1. Once: `databaseCopyWayOut` is `true` in `settings/staging.json`, and network and data are deployed with it. It is on there since 27 December 2026. A Supabase project needs it: the beta's own database fetches the copy, and Supabase's direct address has only IPv6. "Settings that need more than a deploy" says what it does.
2. Once: `koott_fresh` is there. Store `bootstrap/ADMIN_DATABASE_URL` (the table under "What is stored, by whom, and when it goes"), run `once.js bootstrap-fresh`, delete the address and have the admin's password changed. Then store `task/FRESH_DATABASE_URL` (`api/DATABASE_URL` with the name `koott_fresh`) and run `once.js migrate-fresh`.
3. Under `/koott/staging/task/`: `OLD_DATABASE_URL` and `COPY_LOGIN_URL` of the trial project. Then a release, because only a release gives these three to the task. After it, with `release/database-copy` off, store `bootstrap/ADMIN_DATABASE_URL` once more with the admin's password of today, run `once.js make-next --target staging --commit <commit>`, delete the address and have the password changed.
4. `task.js copy start --next --target staging`, then `copy status`, `copy fill-in`, `copy compare`, `copy history`, each with `--next`.
5. `copy remove --next`. For another round `copy again --next`: it empties `koott_next` and copies everything anew. When a release brought a new migration in between, first `copy migrate --next` (below). `copy start --next` refuses a `koott_next` with rows.

While it stands, every copy command without `--next` refuses, and changes nothing. Two things nobody checks, so a person keeps to them:

- **No release of the beta between `make-next` and `copy remove --next`.** A new migration goes into `koott` and `koott_fresh` alone, and then `copy again --next` refuses (a migration is missing) and so does `make-next` (rows are there). The way on: `copy remove --next`, `copy migrate --next`, `copy again --next`. The second applies the missing files in `koott_next`, needs no admin's address, and refuses while the copy stands. When it fails, `koott` and the releases are not touched.
- **The beta is not put to sleep in that time** ("Sleeping", `canSleep`). Its database would stand still, and the old side keeps every change for it until its disk is full or it gives the copy up. First `copy remove --next`.

## Another try after a return

Koott went back to the old system (`scripts/database-copy/ANSWERS.md`, 18), and wants to try again. The database `koott` is never opened or filled again: it holds what only the new system had. So another one is made beside it on the same server, `koott_next`, by the user. Nothing of the set-up is deployed for it, and no role gets more: `OnceStart` reads the two addresses it needs already.

**When it is needed:** as soon as the site was opened on `koott` and the old system leads again, also when nobody booked in between. Also when a way back before the opening ended with `back.js end --leave`, because `undo` had stopped. Not when the return happened before the opening and `copy.js resume` went on: then `koott` is used further (`ANSWERS.md`, 18). Not either when `open` said NO WAY BACK: then `koott` is used further too. But also when `resume` itself says that this database is not used any more. When no other try is planned: "No further try", below.

1. **The earlier try is over**, while `koott` is still the one in use: `back.js end --going-back` ended with 0 (before the opening `back.js end`; each also with `--leave`), then `copy.js remove` (or with the word `ANSWERS.md` says). `returnFeed` and `databaseCopy` are off and deployed, so no sender runs. Both have to come first: later no command reaches `koott`. **Delete nothing under `task/`**, also where "Switching off" below says so: the one-off task of the last release names those addresses and does not start without them, and no release is possible until step 11. Was one deleted: store it again under the same name. `OLD_DATABASE_URL` stays for the same reason, and it opens the old, live database with all its rights: so nobody starts a one-off task in this time but for these steps. `make-next` looks for itself and refuses while something of it stands.
   **The return waits for no list.** A backup of the database is made on the same day (RDS, "Take snapshot"); that takes nobody's time. What only `koott` holds is written out afterwards, in peace: `koott` stands untouched, and only step 6 waits for it. It is plans and who bought which, coupons and their use, prices kept with the therapist, refund requests, days off, tasks, staff records, and everything `back.js held` calls ONLY HERE, HELD BACK or LOOK AT. One command writes these rows into a file in the private bucket, never into the log, because names of clients are in them; `fileCopy` on and deployed first. The file goes under `file-copy-reports/`, which the API, the jobs and the site cannot read; whoever opens it needs `koott-production-read-reports`. **That command is not built yet** (story 2.3): until it is, nobody begins step 6.
2. Store `/koott/production/release/database-copy` as `off`.
3. Store `bootstrap/ADMIN_DATABASE_URL` once more, as in the table above, with the admin's password of today.
4. `node deploy/release/once.js make-next --target production --commit <commit> --allow-production`, with the commit of the release whose changes went into `koott` last (another one is refused, and the right one named). It makes the empty database, production's structure, the rights and every migration, shuts both doors of the switch there, so that no job writes to a copied client, and checks it against `koott_fresh`. Good: `koott_next is ready`, exit code 0. Anything else: put right what it names and run the same command again; it goes on where it stood. When only the check fails because `koott_fresh` is behind: `once.js migrate-fresh`, then this one again.
5. Delete `bootstrap/ADMIN_DATABASE_URL`, and have Secrets Manager change the admin's password at once, as its last line says.
6. The file of step 1 is there and somebody has opened it. Store **both** addresses again with `koott_next` in place of `koott`, and nothing else in them changed: `api/DATABASE_URL` and `rest/PGRST_DB_URI`. The old system leads, so nobody is on the new site.
7. ECS, `koott-production-rest`, Update, "Force new deployment": the database API reads its address only when it starts. Wait until it runs.
8. `LIVE_JOBS` and `SHEET_WRITING` are `off`. Then start the API and the jobs, no release: ECS, `koott-production-api` and then `koott-production-jobs`, Update, "Force new deployment", desired tasks 1. Their definitions name each secret and not its value, and so does that of the release's one-off task: each task reads the address when it starts, so all three now have `koott_next`. **No release yet:** it ends when nothing runs as API or jobs, and `koott_next` is still empty.
9. Store `release/database-copy` as `on`. Then as the first time, in the release's own one-off task: `copy.js start`. It asks the database API which database it reads, and refuses when step 6 or 7 was left out.
10. When `copy.js status` says `HEALTHY`: `copy.js fill-in`. Then for the way back of this try `back-rights` once more, steps (a) to (c) under `returnFeed` below, with new passwords in both addresses, because `back-rights-away` and `back.js end` took the two logins of the earlier try away. The login `koott_back` is the whole server's, so its command still names `koott`, and `BACK_LOGIN_URL` may name either.
11. **Now a release**, also when it is the same pair of commits. The copy goes on meanwhile:
    - `node scripts/setListingWebhook.js`, as under "Telling the API and the site to read again": the new database has no address yet
    - the release with `old_system_leads` ticked (at a terminal `--old-system-leads`). It warns `NO POST IS ON THE SITE`, which is right: the posts come with the content load on the night. It is refused when the database does not agree that the old system leads
    - `copy.js status` says `HEALTHY`: only now `databaseCopy` on again, deploy "watch"

    From here on releases migrate `koott_next`.

    **No alarm watches steps 9 to 11**, because `databaseCopy` is off: when the copy stands still, the old side keeps every change for it, and nobody is told. So one person looks at `copy.js status` morning and evening, and after everything that was started here, until the alarms are on again.

    **The release is bad** (it went back by itself, or never got out): the copy goes on, so nothing presses. `release.js finish --undo` if it stopped half way, because an unfinished one blocks the next. Then find the cause, and release again.
12. `senderLogin.js`, in the one-off task of that release: it makes the login `koott_sender` on the old side again.
13. Everything else as the first time, and these are easily forgotten:
    - the file copy once more (`fileCopy` on and deployed, then `scripts/file-copy/run.js`): the old system took files since
    - clients deleted on the new system in the first try: the way back deleted them on the old side too, so the copy brings those with money records as "Deleted client", without the mark `erased_at`; the builder sets it after the opening. Only rows that `back.js end --leave` named as `LEFT BEHIND` may still hold the person: write those ids down in step 1, and delete those clients again after the opening
    - `SHARE_TASKS_SINCE` is the day of the new opening, not of the first
    - `fileCopy` on and deployed before the content load of the night, which looks whether each picture is in the store; the load itself comes after `back.js mark`
    - plans, coupons and prices of the first try, from the file of step 1: only after `doors.js bookings open`, because until then the new system refuses to save them, and before packages are sold
    - Koott's two Google accounts are connected again right after the opening, before the first test booking: their logins stood in `koott`. Not when `GOOGLE_REFRESH_TOKEN` is stored and both are the same account
    - `LIVE_JOBS` on in the evening of the night, while the jobs' door is shut; `SHEET_WRITING` on at its end, when the old system has stopped for good

**There is no third try with these commands.** Once `koott_next` is in use `make-next` refuses, and nothing here empties or drops a database. The builder then adds a name. The same when `koott_next` holds rows already.

**`copy.js again` in `koott_next`**, after a pause that was too long: as in the first try, until the site is opened there. It empties the copied tables and begins anew, so go on at step 10 with `fill-in`. When the content load stands there already: first `new-load.js undo`.

**When `koott` may go:** no command here drops a database, and it costs nothing more on the same server. Payments and refunds that only the new system knew are in it. So it goes only when finance has them elsewhere, nobody needs the file of step 1 any more, and a backup of it is kept; by the builder, with the user's yes on that day.

### No further try

The old system stays, and nobody wants another one. After `back.js end --going-back` (before the opening without that word), `copy.js remove`, `senderLogin.js --away`, `once.js back-rights-away` and `old-side.js same` have all ended with 0, and `returnFeed` and `databaseCopy` are off and deployed (the sender and the scheduled looks use these addresses):

- **`task/OLD_DATABASE_URL` is deleted now, by the user.** It opens the old, live database with all its rights, and nothing needs it any more. No login with fewer rights takes its place: whoever reads for a comparison needs one only while there is a copy. Before that day it has to be this login, because `copy.js` and `senderLogin.js` make and take away logins with it.
- With it go `COPY_LOGIN_URL`, `SENDER_LOGIN_URL`, `BACK_LOGIN_URL` and `FRESH_DATABASE_URL` under `task/`. The logins of the first three are gone already; that of `FRESH_DATABASE_URL` is the new database's owner and stays.
- **Afterwards the one-off task does not start**, because its definition still names them. That is right as long as the new system stands still. Shall it run again: a release with `old_system_leads` ticked makes a new definition without them. It needs the API and the jobs running, and `release/database-copy` on `off`.
- An address that was stored may have been read. Whoever wants to be sure changes the password of the old database at Supabase as well. koott-backend has no address of the database in its code; whether anything else uses that password, the user has to know before.

## One of each email, to Koott's own mailbox

`once.js emails --target production --commit <commit> --allow-production`, by the user, before the first release or after one: 59 emails with made-up people go through the real mail server to the mailbox that koott-b sends from (`api/EMAIL_USER`). No other address can be given, and none is printed. It gets the settings of email (`EMAIL_*`, `EMAILS_OFF`, `SMTP_*` without the login of the security alerts, the header pictures and the addresses of the site) and nothing else: no database, no Razorpay key. `OnceStart` reads that place already, and the network lets email out, so nothing is deployed for it. Before the first release the commit is the one of `once.js images`, afterwards the one whose changes went into `koott` last. Exit code 0: all went; 1: some did not, and it names them; 2: it refused and sent nothing. The test system sends no email, so there the command is refused.

## Settings that need more than a deploy

- **`namesOn`**: needs both certificates. Making the database, `migrate` and filling it work with it off. Switch it on after that and before anybody signs in: change `settings/<env>.json`, then deploy network, services (`BalancerCertificate`) and front (`FrontCertificate`), in this order. That touches CloudFront's doors to the load balancer, its two listeners and the CloudFronts, and the check fails when it would touch anything else. For some minutes nothing answers. Do it before real clients are there. The doors of both positions have groups of their own, because Amazon's list of CloudFront fits into a group only once; so it works in both directions without asking AWS for more.
- **`databaseCopyWayOut`**: AWS gives a running database its IPv6 address, and refuses it for a new one. So deploy with it off, and switch it on when the database is there. The database may stop for a short time.
- **`databaseCopy`**, while the copy of story 2.1 runs: every 5 minutes AWS starts `copy.js status` as a one-off task, always with the image that was released last, and at 03:30 in India `copy.js compare`. Three alarms: `copy-behind` (5 minutes behind, or three looks said nothing, also because they did not start), `copy-act-now` (exit code 4: the old database holds too much for the copy) and `copy-compare` (for 26 hours no comparison ended with exit code 0: it found a difference, could not compare, or did not run). `copy-compare` rings from the day it is switched on until the first good night. Switch the setting on once `copy.js status` says HEALTHY, and after a first release: while the copy still catches up it writes no line, and the silence would ring. Off before `copy.js open`. It needs:
  - `OLD_DATABASE_URL` stored under `/koott/<env>/task/`: the address of Supabase's **session pooler**, port 5432 (not 6543). It answers over IPv4, and the tasks have no IPv6. Only the one-off task reads that place, never the API, the jobs or the site.
  - `FRESH_DATABASE_URL` in the same place, for `copy.js start`: "The database production is copied into".
  - `COPY_LOGIN_URL` in the same place: Supabase's **direct** address. The new database itself uses it, for its subscription. That address has only IPv6, so it needs `databaseCopyWayOut`.
  - **to try first, on staging**: whether an RDS server gets out over IPv6 for a subscription at all. If not, Supabase's paid IPv4 add-on is the way, and buying it is the user's decision.
  - a released koott-b that writes the line `copy.behind` (since `fdce7f1`). An older one leaves the alarm `copy-behind` ringing all the time.
  - two rights that the server's admin gives once, before `copy.js start`: `once.js rights`, before the first release, while the admin's address is stored ("The database production is copied into"). With them `copy.js` says without the database's log where the copy stopped and why. **To try first, on staging:** whether Amazon's master user may give them.
  - in production: a step of the user's. Nobody else switches it on there.
  - a release after each deploy that changes the one-off task. Such a deploy makes a new version of the task without a released image, and every look fails until the next release. For the same reason a release names the version of the set-up on its page, and refuses when it changed after that.
  - in production the command carries `--allow-production`, which koott-b otherwise leaves to the user alone. `status` changes nothing.
- **`returnFeed`**, from just before `back.js start` to `back.js end` (story 2.3): the sender of the way back (below) and its alarms. The check refuses it with a disk or a limit that is too small for two days. What to do when one of its alarms rings: `scripts/database-copy/ANSWERS.md`, 21. They do not hang on one figure:
  - `way-back-silent`: for 15 minutes the sender did not write `{"event":"way-back.alive"}` into the log of the one-off task. It writes it once a minute, only when it got on or has nothing to do; so one that runs and cannot send rings too, and so does `back.js stop`. Between the deploy and `back.js start` it rings too, after 15 minutes.
  - `way-back-stands`: the database keeps half of `stoppedCopyGb` for the old side. **To see first, on staging:** whether Amazon's figure `OldestReplicationSlotLag` also counts a place that nobody reads.
  - `database-storage`: there always, below 3 GB; with `returnFeed` below 15 GB. The full limit leaves more than that free, so then something else fills the disk.
  - **The sender is a service of its own**, `koott-<env>-sender`: ¼ processor, 0.5 GB, the doors of a one-off task (out, and to the database; nobody comes in), no right on AWS, and only its three addresses. The one of the old database has a login of its own, `koott_sender`; the sender cannot read `OLD_DATABASE_URL`, whose login owns the tables. A service and not a task that a person starts, because AWS then starts it again by itself, after a crash and when a host goes. Never two: the old one stops first (0 and 100 percent, no zone rebalancing). Should AWS lose sight of a host and start a second one all the same, the database lets only one send, and the other ends.
  - **The login of the way back first**, days before the night, by the user. The set-up and the running release must be ones that have `back-rights`. (a) Store `task/BACK_LOGIN_URL` and `task/SENDER_LOGIN_URL` (below), and once more `bootstrap/ADMIN_DATABASE_URL` (the table above). (b) `node deploy/release/once.js back-rights --target <env> --commit <commit>`, on production also `--allow-production`; the commit is the one of the last release. Good: `The login koott_back is there. It may stream changes.`, exit code 0. (c) Delete `bootstrap/ADMIN_DATABASE_URL`, and have Secrets Manager change the admin's password at once, as its last line says. (d) **Make a release.** The one-off task in which `back.js` runs has only those addresses that were stored when the last release was made; without this, `back.js mark` says `BACK_LOGIN_URL is not set`. The same holds for every address stored later under `task/`: the answer is always to make a release. After `back.js end`: store the admin's address with its new password, `once.js back-rights-away` with the same words, good: `The login koott_back is gone.`, then delete the admin's address and change its password again. Delete `task/BACK_LOGIN_URL` only when `returnFeed` is off ("Switching off", below), and make a release right after: the one-off task of the last release still names it, and does not start without it.
  - **Switching on:** (1) `/koott/<env>/task/SENDER_LOGIN_URL` and `BACK_LOGIN_URL` and `api/DATABASE_URL` are stored, the first two also used: `backRights.js` and `senderLogin.js` have made their logins. `SENDER_LOGIN_URL` is `OLD_DATABASE_URL` with the login `koott_sender.<project>` and a new password of 16 or more characters, as SecureString; without one of them it does not start, and the deploy stops after three tries. (2) `returnFeed` true. (3) Deploy services with `--parameters koott-<env>-services:SenderImage=sha256:…`: the image digest that ECS shows for the running task of `koott-<env>-api`. The release that runs must be one that has `scripts/database-copy/sender.js`. (4) Deploy watch, then access if it was never deployed since. The sender now says "No feed is set up yet" and waits. (5) `back.js start`.
  - **A release after a return to the old system** ("Another try after a return", step 11, or "No further try"): start it with `old_system_leads` ticked, on the command line `--old-system-leads`. In `koott` the posts of the content load stay; `koott_next` has none before its own load. The database is asked first and has to agree that the old system leads. Without the word, a release that finds an empty list goes back (`deploy/release/README.md`).
  - **Which version it runs:** the image named there, through every release and every way back of a release, until a person deploys services with another `SenderImage`. Nothing throws an image away: the stores have no clean-up, and a release may delete none. The sender reads its addresses when it starts; after a change of one, ECS, `koott-<env>-sender`, Update, "Force new deployment".
  - **Switching off:** after `back.js end`, which also takes `koott_sender` away from the old database, `returnFeed` false, deploy watch, then services. That takes the sender away. Then delete `task/SENDER_LOGIN_URL` and `task/BACK_LOGIN_URL`, and make a release right after, for the same reason as above. **Not after a return to the old system:** then they stay ("Another try after a return", step 1).
- **`stoppedCopyGb`, `databaseGb`, `databaseUpToGb`**: a database on Amazon writes about 18 GB a day for a copy that stands still, also when nobody uses it (a file of 64 MB every 5 minutes). Two days need 36 GB; 50 leave room for Koott's own changes. When the limit is full, the way back is lost and the live database goes on.
  - **Production begins with 50, 80 and 120** (26 December 2026), so that no disk has to be enlarged before the switch. Before `returnFeed` and `back.js start` look once: RDS shows the database as Available, with 80 GB or more. If the disk has grown by itself, write its size of that day into `databaseGb`, never less, before the next deploy of data.
  - If a disk has to be enlarged later (staging, or production above 120): nothing stops for it. Amazon says of a larger disk "Downtime doesn't occur during this change", and that the database may be slower meanwhile ([Settings for DB instances](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ModifyInstance.Settings.html), read on 26 December 2026). While it optimises, the disk is never slower than the lower of the old and the new size; below 400 GB both have the same speed, 3,000 operations and 125 MB a second ([storage](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Storage.html), the same day).
  - Until the optimising is over Amazon refuses every other change of the disk, also its own growing, and it allows four in 24 hours. It names no time for the optimising; so three days or more before a switch, and not on the night. Wait until RDS shows Available, no longer Storage-optimization.
  - A disk never shrinks again. Changing the limit needs no restart. Staging keeps 5 GB, which is 6 hours: for a trial of the way back there, set all three as above first.
- **`filesInBoth`**: on as long as koott-b runs with `STORAGE_MODE=both`, because only then the jobs count the files that wait for repair. A switch of its own: the files are copied (`fileCopy`) before that mode begins, and the mode goes on after the copy is done. One switch for both would ring for nothing, or not at all. Switch it on only after the line `files.waiting` stands in the log of the jobs (it also needs `LIVE_JOBS=on`), and off before going back to the version before, or before `STORAGE_MODE=s3`: then the line stops, and the silence would ring.
- **`fileCopy`**: the one-off task may read and write (never delete) both buckets. In production for the weeks of the move. On in staging, because the load of the old site's content looks whether each picture is in the store.
- **`sitePassword`**, on staging only: one shared password in front of the site, as a small program in CloudFront (`lib/password.js`). The first deploy of front goes without a value, and nobody gets in. Once `scripts/beta/settings.js write` has stored the password, before the first release, and again whenever it changes: make the fingerprint with the command at the top of `deploy/release/site-password.js` and deploy front with `--parameters SitePasswordHash=<what it printed>`. A changed password locks out everybody who had the old one. People are told the password by the user; it stands in Parameter Store, `/koott/staging/front/SITE_PASSWORD`. The API and the media stay open, and so do the built files of the site, which hold nothing that is not public on GitHub.
- **`canSleep`** never together with `databaseCopy`: a copy that sleeps makes the old, live database keep every change until its storage is full.

## Sleeping (the beta only, by hand)

Asleep it costs about $26 a month, awake $88 (`cost/README.md`). To put it to sleep, with nobody's release running:

```
aws cloudwatch disable-alarm-actions --alarm-names ${=$(aws cloudwatch describe-alarms --alarm-name-prefix koott-staging- --query 'MetricAlarms[].AlarmName' --output text)}
for app in jobs site api rest; do aws ecs update-service --cluster koott-staging --service koott-staging-$app --desired-count 0 --query service.serviceName; done
aws rds describe-db-instances --query 'DBInstances[].[DBInstanceIdentifier,DBInstanceStatus]' --output text   # AWS made the name
aws rds stop-db-instance --db-instance-identifier <the beta's> --query DBInstance.DBInstanceStatus
```

(`${=…}` is for zsh, the shell of a Mac: it makes one word of each name.) To wake it, the other way round, each once the one before is healthy: `aws rds start-db-instance`, which takes some minutes; then `--desired-count 1` for rest, api, site, jobs (only rest when the last release ended with bookings paused, or none ever ended good: api would open bookings on a version that failed, and the next release starts the others itself); the alarms last, with `enable-alarm-actions`.

- **AWS starts a stopped database again after 7 days, by itself and without a word to us.** Forgotten, it costs about $0.50 a day, $15 a month. So somebody looks every week and stops it again. With everything left awake it is about $2 a day.
- The alarms are muted, so none of them tells of this. The budget does, hours late.
- A deploy of services while it sleeps may start the database API again. Look afterwards.
- A release needs it awake.

## Taking the beta down

Only after the user's yes, by exact name, and with nothing in it that is still needed. Each stack has termination protection: switch it off for this one, then delete it. In this order, because the later ones are used by the earlier: watch, access, front-log, front, services, data, network, budget. What data leaves behind on purpose is in the next part. The images stay in the stores of `koott-account`, which production uses too. The parameters under `/koott/staging/` were made by hand and stay: delete them by name.

## What stays when data goes

The parts of data stay when the stack goes. That is also so when AWS takes back a **first** deploy that failed half way, and then the next try stops at names that are taken: the bucket `koott-<env>-releases` and the two buckets with the account's number at the end. The key stays too, without its name, and costs $1 a month. The same in `koott-account`: the two image stores and GitHub's sign-in.

- Before the first deploy, see whether the one name without our number is free: `aws s3api head-bucket --bucket koott-<env>-releases`. 404 is free. 403 or 301 means that somebody else in the world has it: then ours needs another one, in `deploy/release/names.js`. Nothing of ours could go to theirs: every right on it holds only for a bucket of our own account.
- Make the first deploy with `--no-rollback`. If it fails, everything that was made stays in the stack (`CREATE_FAILED`). Put the cause right and give the same command again: it goes on from there, and nothing has to be deleted.
- If AWS took it back all the same (`ROLLBACK_COMPLETE` or `ROLLBACK_FAILED`), `cdk deploy` wants to delete the stack first, and its termination protection refuses that. Read in CloudFormation, Events, which parts stayed. After the user's yes, by exact name: switch the protection of this one stack off, delete the stack, and take away only what this try made and what is empty. A key is set to be deleted after 30 days. The database refuses to be deleted (`DeletionProtection`) and can hold the clean-up: switch that off for this one, only while nothing is in it.
- Once anything has been stored there, never.

## The reports of the file copy

`scripts/file-copy` writes them into the private bucket under `file-copy-reports/` (the one place is `REPORTS` in `lib/parts.js`, and koott-b is given the same name with `--reports`). They hold names of clients' files. The API, the jobs and the site are shut out of that folder by name, whatever else they may do.

- To read them, a person needs the policy `koott-<env>-read-reports`. The set-up attaches it to nobody. The owner of the AWS account attaches it to the person's own sign-in (IAM, Policies, Attach), and takes it away after the switch.
- To accept a difference, a person saves `accepted.json` into the report. That needs the policy `koott-<env>-accept-differences`, which writes this one file and nothing else. It is a policy of its own, so that a person who only reads cannot decide what may stay different. Attached to nobody as well: give it for the decision, and take it away afterwards.
- After the switch the owner of the account deletes the folder's files. The bucket keeps deleted ones for 30 more days, and then they are gone.

## Telling the API and the site to read again

The content load (`scripts/wix-backup/new-load.js`) and the listing refresh of the jobs call the API and the site from outside, over CloudFront, like everybody else. No door inside the network is needed, and CloudFront passes these calls on without keeping anything. Give them the public addresses, with `https://`:

- the API: `node scripts/setListingWebhook.js` saves `https://<address of the API>/api/internal/listing-changed`. That call carries a secret too, so koott-b makes it at CloudFront's own name of the API, asking for the name that is saved. Each release gives that name as `API_FRONT`, from `release/api-front`; nobody stores it, and in production nothing is sent without it. It needs `namesOn`. The database itself calls nobody: that happens only with the extension pg_net, which production does not have
- the site: `FRONTEND_REVALIDATE_URL` is `https://<address of the site>/api/revalidate`. The call carries a secret, and until the web addresses move that name leads to the old site. So koott-b makes it at CloudFront's own name, asking for the site's name, before the move and after it. It knows that name as `SITE_FRONT`, which each release gives to the API, the jobs and the one-off task from `release/site-front`; nobody stores it. In production nothing is sent without it. It needs `namesOn`

While `namesOn` is off, these are the outputs `ApiAddress` and `SiteAddress` of the stack front. `SITE_ADDRESSES` stays empty as long as an environment has one address for the site (staging always): that setting wants a main and a portal entry. Then `FRONTEND_URL`, `ALLOWED_ORIGINS` and `SESSION_COOKIE_DOMAIN` say where the site is. In the rehearsal of the switch `night.js` cannot look at the pages then: it says so, asks only the API for therapists and posts, and somebody opens the site. At CloudFront's own addresses nobody can sign in: the site and the API have no name in common there, so no cookie reaches both. An address inside the network does not work: the site answers it with 404. The load looks at the stored pictures too, so on AWS it needs `fileCopy` on.

## Alarms that count lines of koott-b

- `copy-behind` counts the lines `{"event":"copy.behind","seconds":<number>}` that `copy.js status` writes last, into the log of the one-off task. There is no line when it is not known, so the alarm waits for three looks without one. Only with `databaseCopy`.
- `way-back-silent` counts `{"event":"way-back.alive"}` in the log of the one-off task, where the sender of the way back writes too. Only with `returnFeed`.
- `files-to-repair` counts `{"event":"files.waiting","count":<number>}` in the log of the jobs, also when the number is 0. Only with `filesInBoth`.

If koott-b does not write such a line yet when the setting goes on, the alarm rings: silence counts as a problem.

## The certificate of the database

RDS shows a certificate that Amazon signed itself, and Supabase's is signed by Supabase. koott-b's image has both lists of signers, and `__tests__/imageContents.test.js` holds their sums.

- **koott-b, the new database**: its Postgres library takes `sslmode=require` as "check it", so without the list every connection to RDS **fails**. `DATABASE_URL` ends in `?sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem`. The same for the bootstrap of step 7. The file is Amazon's `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`.
- **koott-b, the old database**, for the copy and the comparison: `OLD_DATABASE_URL` ends in `?sslmode=verify-full&sslrootcert=/app/certs/supabase-root-2021.crt`. Not so `COPY_LOGIN_URL`: the new database's own server reads it, and has no such file. It ends in `?sslmode=require`. The file is good until April 2031.
- **PostgREST** (open): `sslmode=require` encrypts, and does not check who answers. `verify-full` needs the same file inside its container, and its image is somebody else's, without a shell. The smallest way that downloads nothing here: once koott-b's image has the file, a first small container of that image copies it into a folder that both share, and PostgREST starts after it. That ties PostgREST to a version of koott-b's image, which a release does not touch. Until this is decided: `PGRST_DB_URI` with `sslmode=require`. The way is inside our own network, and only three parts reach the database.

## Accepted, or to decide

- **Inside the network the traffic is plain HTTP**: from the load balancer to the site and the API, from the site to the API, and from the API, the jobs and the one-off tasks to PostgREST, with the key of the database API in it. Also with `namesOn`, which encrypts the way from the visitor to the load balancer. AWS keeps one customer's network apart from another's, and only the listed parts may speak to each other. Encrypting it too needs certificates in every container.
- **An error of the database can still name one value.** Its log gets no row, no statement and no parameters. But Postgres writes the first line of an error, and some of those quote what was wrong: `invalid input syntax for type integer: "…"`. RDS keeps that log 3 days.
- **The flood limit counts Google too.** With `floodLimit` on, Google's crawler is counted like anybody and can be blocked, which hurts the search ranking. Start the rule as Count, or exempt verified crawlers, before blocking. The set-up has only the blocking form today, so this is to be built before `floodLimit` goes on.

## What the check cannot know

Only a real account shows these. Each has to be tried on staging first.

- That AWS takes the templates at all: every value, every right that a deploy needs, the account's own limits (Amazon's list of CloudFront counts as 55 rules and a group holds 60; five groups at one load balancer, and it has four).
- That CloudFront throws away a visitor's own `CloudFront-Viewer-Country`, and keeps nothing it should not. The check plays CloudFront after AWS's description.
- That RDS for PostgreSQL 17 lets `max_slot_wal_keep_size`, `log_error_verbosity`, `log_min_error_statement` and the two `log_parameter_max_length` be changed. Amazon's pages name `log_statement` and `log_min_duration_statement` as changeable; for the others they do not say it. If one is refused, the deploy of data stops: do not go on without it. Then try with made-up answers that no row, statement or value of a refused insert reaches the log.
- That ECS names our account (`aws:SourceAccount`) when it takes on the role a task **works** with, as Amazon describes. The roles that **start** a task do not ask for it, because Amazon does not describe it there.
- That an RDS server gets out over IPv6 for a subscription (see `databaseCopy`).
- That S3 refuses the prepare role a record that is there already, and a write without `If-None-Match`.
- That the schedule starts the newest version of the one-off task, that exit code 4 rings, and that `copy-compare` goes quiet after a good night and rings after one without a comparison.
- That the comparison fits into the size of the one-off task (`task` in the settings), with the whole database.
- That a role from `scripts/bootstrap-database.js` gets past row security without a superuser.
- That `OnceStart` is enough for `deploy/release/once.js` to start its tasks, and that a stopped first deploy goes on with the same command (`--no-rollback`): read in the code of `cdk`, not tried.
- That the program with the shared password runs at CloudFront as it does here, that browsers ask for the password once, and that the way back from Google's sign-in carries the cookie.
- That S3 refuses a private file without a link, with a changed link and with an old one.
- That a large upload that waits 60 seconds gets through, and that koott-b sees the visitor's real address behind two proxies.
- That GitHub's sign-in is refused for another branch, a pull request and another workflow.
- That the API, the jobs and the site get no report of the file copy, and that a person with the policy gets them.
- That the sender's task carries the label `koott:part` = `sender` (`propagateTags`), and that AWS then refuses a release to stop it.
- That each alarm rings, and that an AWS event without a receiver is counted (`release-went-back`).
