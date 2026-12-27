# Making a change

1. Make it on a branch, with a test for what it does.
2. Run the checks for the parts you touched, such as `node scripts/checks.mjs run server calendar`
   ([.github/CHECKS.md](.github/CHECKS.md)), and `npm run typecheck`.
3. Open a pull request saying what changes for the people who use Dakiya.

Ask in an issue before building something large. Some things were left out on purpose: help-desk features (ticket
numbers, assigning, workloads), OpenPGP, tracking whether sent mail was opened, and administration in the phone app.

## Good to know

- **Database changes** are migrations in `apps/gateway/src/db.ts`. Never edit one that has been released; add a new one.
- **The server's tests share one database** (`TEST_DATABASE_URL`) and empty it: run one of them at a time.
- **Browser tests** need the web app built (`npm run build -w @dakiya/web`) and
  `npx playwright-core install chromium-headless-shell`. `DAKIYA_SCREENSHOTS=<folder>` keeps a picture of each page.
- **What the server sends** is described in `packages/shared`, and the tests hold every reply to it. Change the type with the
  server; a new reply needs its type said where the web app asks for it.
- **A new address on the server** must be called by the web app or the phone, or be listed with a reason in
  `apps/gateway/src/route-map.test.ts`.
- **The service runs in a sandbox** the tests do not have (`packaging/deb/dakiya.service`): no writing outside its own
  folders, no network interfaces list. Try a change that needs the system on an installed copy.

## Words and languages

Every text goes through `t('…')`, or `tn(n, 'one', 'other')` for counts, keyed by the English, with its French, Hindi and
Punjabi in `apps/web/src/locales/*.json`. Dates go through `formatLocale()`. A message with something in it is written
`'No tag {name}.'` and given the value, never built with a template literal: the tests could not find it.

The server's own messages (`fail(…)`, `tr(…)`, `say('…')`) are translated in the same files. The phone app translates
them too, in its own repository: its check "Works with the server" fails until a new one has been added there.

Corrections from people who speak these languages are very welcome.

## A change that needs the phone app too

The phone app is in `dakiya-android`. Put both repositories side by side in one folder and the tests that compare them run
by themselves. Change the server first, in a way the phone app people already have still works with, then the phone. A new
address only the phone will use goes in `COMING` in `route-map.test.ts` until it does.
