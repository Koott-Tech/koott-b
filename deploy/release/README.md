# Releasing koott-b and koott-f together

One command brings a pair of commits, one of each repository, into an environment, checks it, and puts
the old pair back when something is wrong (parallel AWS story 9.2). `local` is containers on a Mac.
`staging` and `production` are AWS, and run on GitHub only (see "On AWS").

```
node deploy/release/release.js plan   --target staging --api <commit> --site <commit>
node deploy/release/release.js build  --target staging --plan deploy/release/.out/plan.json
node deploy/release/release.js run    --target staging --plan deploy/release/.out/plan.json --approved-by <name>
```

| Command | What it does |
|---|---|
| `plan` | Changes nothing. Names all that is missing at once, or writes the page to approve (`page.md`) and `plan.json` |
| `build` | Builds both images, or takes those that are there, and writes their fingerprints into the plan |
| `run` | The release. It asks nothing: the approval is the name in this call |
| `back` | The only way to an older commit: `plan` refuses one that does not hold what runs. Runs an earlier good pair (`--to`, else the one before). Without `--approved-by` it only says what it would do |
| `finish` | Ends a release whose program died (one that had ended already is only closed). It goes on, or with `--undo` puts the old pair back. Without `--approved-by` it only says what it would do |

`--old-system-leads` is explained under "What a release does". `--decided-by`, `--not-on-staging` and `--fresh-may-wait` take a role from `names.js` (founder, tech lead, …), never a name:
the runs and records are public while the repository is. For the same reason a failed database change is
only named. Its text can hold rows of the database, and is in CloudWatch, or on a Mac in a file beside the records.

Exit 0: good. 1: refused, nothing was changed. 2: the previous version runs. 3: somebody has to decide
or act, and the last lines say who. Once a release has begun it never ends with 1, also when its records
can no longer be written. A program that was killed says nothing at all: then the alarm "no healthy API
for 5 minutes" of the set-up rings.

## What a release does

The database changes, the old jobs stop, the old API stops and the new one starts, the site changes, the
pages are drawn again and looked at, the new jobs start, and all three are watched for 90 seconds.
Bookings are paused between the old and the new API: under a minute on a Mac, more than two minutes on AWS, where the old
API needed 80 seconds to end and the new one 45 to 60 to start (27 December). The site stays open, but for about as long while it changes itself.

- A new API or jobs process starts only when nothing of the old one is left. On AWS the service first gets the new version with
  0 wanted tasks, and 1 only once AWS no longer lists the older version (23 to 53 s). Whoever says both in one call gets a task of
  the older version first. After 3 minutes nothing is started, and the release goes back. It also waits, in the same 3 minutes, until
  AWS calls that deployment COMPLETED; when only that is missing, it goes on.
- AWS can take minutes to create a container at all (352 s on 28 December). While none was ever there it is asked again after 60 s and
  after 90 s more, and never a third time. After 8 minutes the release ends with "AWS created no container for the API within 480 s":
  that is no fault of the program. The 5 minutes to become healthy count from the container.
- When something fails, the old three are put back: within 5 minutes on a Mac, in about 10 on AWS. A database change is never taken back.
- After 30 minutes on AWS a release that has not ended goes back, because the sign-in ends after an hour. One that is cut off all the same says so in the run, and `finish` or `undo` ends it.
- After 46 minutes on AWS, forward and back together, no version is started any more: a person is called, and `finish` goes on with the way back. So the last lines are said before the workflow ends the step at 52.
- `finish` and `back` only say it when the database API is ill, because they also stop things.
- The plan refuses while the database API is not healthy. Its own check asks the database too, so that is seen as well. After the
  approval the database is asked which changes it has, also at the first release, before anything is stopped.
- "Bookings are paused" and "nothing runs" are said only after every one of them was told to stop, and was then seen to be
  wanted no more and gone. When that cannot be seen, the end says that bookings may be open, and what to do by hand.
- As long as `task/FRESH_DATABASE_URL` is stored, the database changes go into `koott_fresh` too. Until the site was opened on the new system it comes first, and a fault there stops the release. After that, or with `--fresh-may-wait <role>` (in the workflow `fresh_may_wait`), it comes last, and a fault is only said: in the run, at its end and in the record (`warnings`). What to do then: `infra/README.md`, "When `koott_fresh` is broken".
- The home page has to list a therapist and the sitemap a post. Only in production, and only until the site was opened to clients for the first time, both may be missing: the first release comes before the database copy, and posts come on switch night. The API must then answer 200 with an empty list, the database itself must hold nothing for that list, and the home page, the sitemap and the blog page must answer 200. The run, its end and the record say so (`warnings`). The database itself says that it was never opened (`scripts/release-task.js opened`); what is not known counts as opened, and so does a site that any earlier release found opened (`wasOpened` in its record). On switch night, before the opening, `node scripts/release-task.js shown` makes the strict check: 0 both are there, 1 something is missing, 2 it could not look.
- **`--old-system-leads`**, for `plan`, `run` and `back` (in the workflow the tick `old_system_leads`): a release while Koott has gone back to the old system, or while another try begins in a new database. Then both lists may be empty too, with the same warning. Whoever starts the release says it; it stands on the page and in the record (`said`). It counts only when the database agrees: never opened, or opened and then closed again by a return. Otherwise the release is refused before anything changes. Never while clients use the new site.
- The site is told to draw its pages again at CloudFront's own name (`site-front`), under its own name, so a release works before the web addresses move and nothing goes to the old site (`utils/revalidate.js`). The API is told of a changed therapist list in the same way, at `api-front` (`utils/listingChanged.js`).
- Where a note says that going back is not safe, that holds from the moment the new API has started: API
  and jobs stay stopped, and the last lines say who decides. A healthy site stays, for reading. One that is not healthy
  is replaced by the previous one, or stopped when there is none or that is ill too; the last lines say which. A release after such a stop keeps to it: when it
  fails too, bookings stay paused.
- Only one release runs at a time. One that gave no sign of life for 90 seconds counts as dead, and must
  be ended with `finish` before the next one.

## On AWS

**The branch.** Everything goes out from the branch `staging`, in both repositories: the beta and production alike
(`branch` in `names.js`, the user's decision of 27 December 2026). `hari-dev` stays the branch the user works on. First
push to `hari-dev` and wait until its checks are green; then bring the same commit to `staging`:

```
git push origin <commit>:refs/heads/staging
```

Take the last commit of a push, because GitHub checks only that one. Only forward, and never by the merge button: that makes a new commit, and a release refuses a commit that GitHub never
checked. The checks run on `hari-dev` alone; a release looks for them by the commit, whichever branch it is on.

Both branches of a repository can be sent in one command. While the checks still run, nothing goes out; a later look sees that they are green:

```
git push origin hari-dev hari-dev:staging
```

**The beta releases itself** (the user's decision of 29 December 2026). The workflow "Beta by itself" (`beta.yml`, `look.js`)
looks every ten minutes or so, after each push to koott-b's `staging`, and when koott-b's checks end. The newest commits of `staging`
in both repositories go out when both have green checks and this pair was never tried on the beta. Nobody is asked, and the record says
"nobody (released automatically)". Otherwise the look ends in seconds, and its summary says why nothing was done:

- A pair whose release failed is not tried again by itself. A new commit goes out by itself; the same pair again: "Release" by hand.
- While another release to the beta runs or waits, and after one that was cut off or where somebody has to decide, nothing starts.
  A person ends that one first: "Release" with `finish`, `undo` or `back`.
- GitHub promises no time for a schedule: a look can come late or be left out. In a public repository it switches the schedule off after
  60 days without activity; Actions, "Beta by itself", "Enable workflow" brings it back. The same menu has "Disable workflow", for a time
  in which the beta must stay as it is. To look at once: "Run workflow" there.

**Production: one start, one approval.** Actions, "Release to production", "Run workflow" (`production.yml`; nothing to fill in). It takes
the pair that runs on the beta now and passed there. When the page is there, the run waits: read it, then "Review deployments",
`production`, "Approve and deploy". It stops with a sentence when the beta is in the middle of a release, or that pair runs in
production already. Whether the old system leads only the database knows, so that is asked right after the approval: when
`old_system_leads` is needed, the release ends there with a sentence and nothing was changed. Nothing that started by itself gets to production:
`release.yml` and `github.js` refuse it before the sign-in.

**Everything rare** is in the workflow "Release", "Use workflow from" the branch `staging`: `finish`, `undo`, `back`, another commit, a role's
decision, `old_system_leads`. Every field may stay as it is; without commits it takes the newest ones for staging, and the beta's pair for production.
In both, `prepare` makes the plan, builds the images and writes the page, and `release` does it.

Code of koott-f (its list of settings, its build script) runs from the commit that goes out, taken out of
git, as a program of its own without the sign-in. The release itself is koott-b's newest commit of
`staging`; the page names it. An image that is stored already is taken only when a plan or a release
of ours wrote down its fingerprint. When a run dies between storing an image and writing that down, the
next plan refuses it: look at it, then remove it from the store or take another commit. Production refuses
in the same way an image of koott-b that staging stored and never released well.

Before the approval (on the beta: before the second job) the run has a role that can read no secret and start nothing. So the page is made
without some things. These are checked right after the approval, before the first change:

- the values of secrets (the page only knows that they are stored). A setting that was added, removed or
  changed after the page was made stops the release, and is named. So does writing the same value again,
  such as `off` for `database-copy`;
- the set-up on AWS. The page names the version of each task definition that the release starts from, and
  says so when that is another one than what runs now. A change after the page was made stops the release;
- which changes the database has. The page takes that from the records of earlier releases. If the
  database lacks one that was not on the page, nothing is done.

### Setting it up

Story 9.1 makes all of this. A release creates none of it, and names what is missing. All names are in
`names.js`, for `<e>` = `staging` and `production`:

| Where | What |
|---|---|
| ECS | The cluster; three services (API, jobs, site): one task, 0 and 100 percent, no zone rebalancing, circuit breaker without its own rollback, each container with a health check and its log in CloudWatch; the one-off task's definition. A service and its family of definitions have the same name, and a change of the set-up is a new version in the family. It arrives with the next release. Going back takes the version that ran before, and the change waits for the release after that. One container of the given name in each |
| Image stores | One for each app. Tags that cannot change |
| Parameter Store | `/koott/<e>/api/…` and `/koott/<e>/site/…`: the settings, secrets as SecureString. `/koott/<e>/task/…`: for one-off tasks alone, such as `OLD_DATABASE_URL`; all of it is secret, and plain text there is refused. A release gives its one-off task the addresses that are stored there at that moment: what is stored later needs another release (an address that was there already and is only changed counts from the next start of each task). `once.js back-rights` makes the login behind `BACK_LOGIN_URL` (infra/README.md, `returnFeed`). `/koott/<e>/release/…`: the values listed in `names.js`. `/koott/<e>/running/…`: written by the release, the version of the task definition each service has; the set-up reads it and never sets a version of its own |
| S3 | The bucket for the records: private, versioned |
| Role `koott-<e>-prepare` | Signs in only from koott-b's GitHub environment `<e>-prepare`. Reads the above (`ssm:GetParametersByPath` without the right to use the key), pushes images, writes `images/…` in the bucket for the records and nothing else there. For production also reads staging's records |
| Role `koott-<e>-release` | Signs in only from the environment `<e>`. Reads and decrypts the settings, changes these three services, registers task definitions, writes `/koott/<e>/running/<api, jobs, site>` (`ssm:PutParameter`, on these three only), runs and stops the one-off task in its own network, writes the records, sends the figure `ReleaseWentBack`, passes the tasks' own roles and no others |
| GitHub environment `<e>` | For production a required reviewer (staging needs none, and works with one: then each release waits for it), "Prevent self-review" off as long as one person starts and approves (see below), "Allow administrators to bypass" off; selected branches: the branch `staging` and nothing else; the secret `AWS_ROLE`. |
| GitHub environment `<e>-prepare` | No reviewer; selected branches: the branch `staging` and nothing else; the secret `AWS_ROLE`; the site's build settings as variables |
| GitHub repository | `staging` as the default branch, because GitHub shows the buttons and runs the schedule of that one only. The variable `RELEASES_SET_UP`: `staging`, later `staging production`. Last of all: until then each run ends with "Not set up yet" |

**One person or two.** For the time being one person starts a release to production and approves it (`selfApproval` in
`names.js`, decided on 25 December 2026). **With one person, a stolen GitHub sign-in is enough to bring a
change live.** What stays: the run stops and waits for the approval, as a step of its own, and the page
names every commit that is new in koott-b and koott-f, so there is something to look at before saying yes.
The branch `staging` is guarded as in `infra/README.md`, step 10.

When there is a second person, all of this at once, in this order:

1. In koott-b and in koott-f, the ruleset "staging: who may change it": add "Require a pull request before
   merging" with 1 required approval and "Require approval of the most recent reviewable push", and take
   everybody off its bypass list; take "Restrict updates" out. From then on nobody changes the branch alone.
2. In koott-b, the environment `production`: the second person as a required reviewer, and
   "Prevent self-review" on.
3. `selfApproval` empty in `names.js`, by a pull request that the other person approves. From then on a
   release refuses to run when "Prevent self-review" is off.

What each role itself demands before it lets anybody in (its trust policy; each compared whole with
`StringEquals`, never with a `*`). AWS holds to this whatever a workflow says:

| Key of `token.actions.githubusercontent.com` | Value |
|---|---|
| `aud` | `sts.amazonaws.com` |
| `sub` | `repo:Koott-Tech@<owner's number>/koott-b@<koott-b's number>:environment:<e>`, or `<e>-prepare`. It names the environment, not the branch |
| `ref` | `refs/heads/staging` |
| `repository_id` | The number of koott-b, so that another repository of the same name does not count |
| `job_workflow_ref` | `Koott-Tech/koott-b/.github/workflows/release.yml@refs/heads/staging`, so that no other workflow gets in |

GitHub gives koott-b the `sub` with numbers in it; the older form without them is not let in. What it gives now,
as `sub_claim_prefix`: `gh api repos/Koott-Tech/koott-b/actions/oidc/customization/sub`. After a rename or a
transfer of koott-b, look there first: the names stand in `sub` as well, and a release then stops at "Sign in to AWS".

For production the run asks GitHub about the reviewer and the approval before it signs in to AWS, so without a person
it never holds a key. A pull request cannot start it: it has no such trigger, a fork gets no sign-in, and
the environments take only `staging`. Whoever may push to `staging` can change the release itself: that is enough
to change the beta, and for production they still need the reviewer.

`production.yml` calls `release.yml` and does nothing itself, because the roles take a sign-in from `release.yml` alone.

GitHub offers required reviewers on the smaller plans only while the repository is public. If koott-b
becomes private, the next run notices that nobody is asked, and stops.

### Changing the AWS set-up beside releases

Going back starts the definition that ran before, with today's settings, role and log group. So:

- Remove a stored setting only after the release that no longer needs it is good. Otherwise the old version
  comes back without it.
- Take a role or a log group out of the set-up one release after the last version that used it.
- Never run a deploy of the set-up and a release at the same time. A set-up that fails and is undone can leave
  the release's label on a definition that was withdrawn.

### What the first run on staging has to show

The run of 27 December came as far as starting the API. How ECS behaved there is in `__tests__/support/awsWorld.cjs`,
and the calls are tried on the real `aws` command (`__tests__/awsCommand.test.js`). Not seen yet:

- The words and forms of AWS's answers, and that the two roles are enough and no more.
- Whether AWS still shows a definition that is inactive: its guide and its API page contradict each other. Going
  back reads the one that ran before.
- The limits in `targets/aws.js`, but for the end of the API (80 s), and how long going back takes in all.
- That "Release to production" signs in: GitHub's guide says that `job_workflow_ref` names the workflow that is called, here `release.yml`.
  If the sign-in is refused, the workflow "Release" with `production` and nothing else chosen does the same.
- That GitHub waits for the reviewer, and that `github.js` reads who it was.
- That the image store gives one image and not a list of them (Docker is told so; the push was never tried).
- That a page can be asked through CloudFront's own name before the web address moves there.
- That an image can be pushed at all, and that Docker's own variable `BUILDX_NO_DEFAULT_ATTESTATIONS`, which
  the site's build gets, keeps the pushed image from being a list.
- What code of koott-f could still see. It is given no key, but on Linux a program of the same user can read
  what its parent was started with (`/proc`). So the commit that goes out has to be one that was reviewed.

## Notes

A change of koott-b that runs in production needs a file in `notes/`, named `<date>-<what>.json`. Only
tests, papers and this folder need none. `notes.js` checks them; `__tests__/releasePlan.test.js` runs that
check over the whole folder and refuses a database change that no note names.

| Field | Says |
|---|---|
| `story`, `why` | What it is, in words for the person who approves |
| `migrations` | The database changes it speaks for |
| `swap` | `stop old first`, or `may run side by side` |
| `backIsSafe` | `false` also needs `backWhy` and `decides` (who) |
| `site` | `needs`: the commit of koott-f that the site must hold; `null` with `needsWhy` while it is unknown, which refuses every release. `order`: `together`, `site first`, `api first` |
| `settings` | Settings that must be there first; `site:NAME` for the site's |
| `before`, `after` | What a person does before the approval and after the release |
| `oldWorks` | Why the running version survives a database change that removes, renames or narrows something |
| `wayBack` | Asked for only while `database-copy` is `on`: whether it writes a value the old system does not know, and what that system then does. See "While the way back runs" |
| `pause` | `true`: it does not survive it, so the old API stops before the database changes |

## While the way back runs

From `back.js mark` to `back.js end` every change of the new database also goes to the old one (`scripts/database-copy`, story 2.3). `/koott/<env>/release/database-copy` stays `on` until `back.js end`; with `off` none of this is asked. The sender runs beside every release: a release does not wait for it, stop it, start one or change its image (`infra/README.md`, `returnFeed`).

| A release must not | Refused by |
|---|---|
| take away, rename or retype a table or column that the old side has, let such a column be empty, or take away one of the old side's rules or unique indexes | the plan: `refusedByTheWayBack` in `notes.js`, whatever `answers.js` says. `back.js mark` and `start` compare the two real databases once more (`between` in `backRules.js`) |
| add or change a column of a copied table that nobody has answered for | the plan: `unansweredForTheCopy` in `notes.js` |
| give an old account a role that the old side does not know | the new database itself (`GUARD` in `backRules.js`, error KB023). A new account with such a role stays on the new side; `back.js held` names it |
| empty a copied table in one go | the new database itself (`GUARD`) |
| write a new word into a column the old side reads by its words, such as `sessions.status`, `payments.status` or `session_type` | nobody can: the old database takes any word there, and has no list. So the plan refuses a note without `wayBack`, and whoever approves reads the answer |

`npm run check:migrations` looks at numbers and row security only, and `release.yml` at nothing of this. Not seen by the plan: SQL that a migration puts together while it runs (`execute format(…)`). After a release that changes the database, run `back.js status`.

## Files

`release.js` the commands, `steps.js` the order and the limits, `record.js` who approved what and whose
turn it is, `notes.js` what the notes mean, `settings.js` which settings are missing, `names.js` every
name on AWS (proposals until story 9.1), `github.js` who approved and whether the checks are green,
`targets/` where it goes. `targets/index.js` lists what a target
must be able to do. `scripts/release-task.js` is the part that runs inside the network.

`once.js` is what a person starts before the first release, `task.js` one command inside the network after it: infra/README.md, "One command inside
Amazon, after a release".

## Proof

```
node --experimental-vm-modules node_modules/jest/bin/jest.js --runTestsByPath __tests__/releaseSteps.test.js __tests__/releasePlan.test.js __tests__/releaseAws.test.js __tests__/releaseWorkflow.test.js
node deploy/local-aws/releaseProof.js good|bad|back|killed
node deploy/local-aws/firstReleaseProof.js
node deploy/local-aws/onNextProof.js
```

The fourth is `task.js` with the trial of the copy (`--next`), and needs Docker. The third is the first release in production, on an empty database, and needs Docker. The second needs Docker and a checkout of koott-f (`KOOTT_F`), and uses koott-b's committed files.
