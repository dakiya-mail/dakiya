# The checks on GitHub

Every pull request, and every change to `main`, is checked by `.github/workflows/checks.yml`. Each part of Dakiya has a
job of its own (LDAP, Google, Calendar, Rules, …), so the list under a pull request names the part that broke. One
failing does not stop the others.

## Finding what failed

- **In the pull request:** the failed job by name, such as "Server · Directory (LDAP)". Under "Files changed", the error
  is also marked at the line of the test that failed.
- **In the job:** its summary gives each failed test, what was expected and what came, and the command that runs the same
  check on your own machine.
- **In "All checks":** one table of every check, the failed ones first.

A check also fails when one of its tests did not run, for want of a browser or an LDAP server: a tick means it was tried.

## With the phone app

"Works with the phone app" fetches the phone app as it is now and fails when a change here would break it: an address it
asks for that is gone, or an answer it could no longer read. The phone's repository makes the same comparison.

## On your own machine

    node scripts/checks.mjs list               # every check, and how many tests it has
    node scripts/checks.mjs run server ldap    # one of them: server or web, then its id

The server's checks need `TEST_DATABASE_URL` and `DAKIYA_SECRET_KEY` (from `.env`; the tests empty that database) and
run one at a time, as they share it. Those marked `needs` in `checks.json` also need what it names: `browser`, the web
app built (`npm run build -w @dakiya/web`) and `npx playwright-core install chromium-headless-shell`; `ldap`, `slapd` and
`ldap-utils`; `postgres`, a `pg_dump` as new as the database;
`android`, the `dakiya-android` repository beside this one, or where `DAKIYA_ANDROID` says.

## Adding to them

- **A new test** needs nothing: it runs in the check whose entry its name starts with, or in "General".
- **A new check** is one line in `.github/checks.json`: an id, the name to show, and how its tests' names start
  (`group > title`). The longest entry that fits wins, so one test can be taken out of a larger group.
- **A renamed or removed test** that an entry named fails "List the checks", which says which entry to put right.
- **Something else a check must have installed** is a word of its own in `needs`, and a step in `checks.yml` for it.

## Before merging

In the repository's settings, under branch protection for `main`, require the one check **All checks**. It passes only
when every other did, so the setting does not change as checks are added.
