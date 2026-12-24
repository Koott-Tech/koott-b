# Releasing koott-b and koott-f together

One command brings a pair of commits, one of each repository, into an environment, checks it, and puts
the old pair back when something is wrong (parallel AWS story 9.2). `local` (containers on a Mac) is
built. `staging` and `production` need `targets/aws.js`, which is not there yet: the command says so.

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
| `back` | Runs an earlier good pair (`--to`, else the one before). Without `--approved-by` it only says what it would do |
| `finish` | Ends a release whose program died. It goes on, or with `--undo` puts the old pair back |

Exit 0: good. 1: refused, nothing was changed. 2: the previous version runs. 3: somebody has to decide
or act, and the last lines say who.

## What a release does

The database changes, the old jobs stop, the old API stops and the new one starts, the site changes, the
pages are drawn again and looked at, the new jobs start, and all three are watched for 90 seconds.
Bookings are paused between the old and the new API. The site stays open, but for a few seconds while it
changes itself.

- A new API or jobs process starts only when nothing of the old one is left.
- When something fails, the old three are put back, within 5 minutes. A database change is never taken back.
- Where a note says that going back is not safe, that holds from the moment the new API has started: API
  and jobs stay stopped, and the last lines say who decides.
- Only one release runs at a time. One that gave no sign of life for 90 seconds counts as dead, and must
  be ended with `finish` before the next one.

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
| `pause` | `true`: it does not survive it, so the old API stops before the database changes |

## Files

`release.js` the commands, `steps.js` the order and the limits, `record.js` who approved what and whose
turn it is, `notes.js` what the notes mean, `settings.js` which settings are missing, `names.js` every
name on AWS (proposals until story 9.1), `targets/` where it goes. `targets/index.js` lists what a target
must be able to do. `scripts/release-task.js` is the part that runs inside the network.

## Proof

```
node --experimental-vm-modules node_modules/jest/bin/jest.js --runTestsByPath __tests__/releaseSteps.test.js __tests__/releasePlan.test.js
node deploy/local-aws/releaseProof.js good|bad|back|killed
```

The second needs Docker and a checkout of koott-f (`KOOTT_F`), and uses koott-b's committed files.
