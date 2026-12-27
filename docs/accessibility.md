# Dakiya: accessibility audit

Checked against WCAG 2.2 at levels A and AA. This is a developer's audit, done with tools and by
hand; it is not a conformance claim and not a substitute for testing by an accessibility specialist and by people
who use assistive technology every day (see what was not covered, below).

## How it was checked

- **Automated rules.** axe-core 4.11.4, with its WCAG 2.0, 2.1 and 2.2 A and AA rules and its best-practice rules,
  run in headless Chromium against the built app, signed in to a copy with sample mail. 40 screens: sign-in; the
  inbox in the dark and light themes; an open conversation; writing a message, with its sending options open; search
  results; attachments; every page of Settings; the calendar; contacts; the administration console; and on a phone
  (390 by 844): the inbox, the menu open, and an open conversation.
- **Reflow (1.4.10).** The inbox and an open message at 320 and 375 CSS pixels wide, for anything that needs
  scrolling sideways.
- **Visible focus (2.4.7).** The first 40 stops reached with Tab from the inbox, each checked for a focus mark.
- **Motion (2.3.3).** Transitions with the device's "reduce motion" on, off, and with reduced motion chosen in
  Settings.

## What was found, and fixed

| Problem | Where | Rule | Fix |
| --- | --- | --- | --- |
| No level-one heading while a message is open | Open conversation | best practice | The message's subject is the page's h1 |
| Names in a message's header too small to tap, and on a phone squeezed under the details button | Open conversation | 2.5.8 | Names at least 24 by 24 pixels; on a narrow screen the buttons go beneath the names |
| The details button smaller than 24 pixels | Open conversation | 2.5.8 | 24 by 24 pixels |
| The compose window's dialog role on a form, where it is not allowed | Writing | 4.1.2 | The window is a dialog with the form inside it |
| Dates outside the month too faint (2.8:1) | Calendar, the small month | 1.4.3 | No longer faded beyond the muted text colour, which passes |
| Day numbers in the month view 21 pixels high | Calendar | 2.5.8 | 24 pixels |
| Two main landmarks, and two unnamed side areas, while the calendar or contacts is open over the mail | Calendar, contacts | best practice | The mail beneath is hidden from assistive technology and the keyboard (inert) while they are open |
| Headings skipped a level (h1 to h4) | Administration console | best practice | Headings above cards there are h2 |
| The search box marked its focus only faintly | Everywhere | 2.4.7 | A stronger border on focus |
| No way to reduce motion beyond the device's setting | Everywhere | 2.3.3 | Settings, Theme, Motion: as the device asks, reduced, or full |
| *Found by the walkthrough below:* | | | |
| The From button named "Choose sending address", not the address it shows | Writing, replying | 2.5.3 | Named "From *address*, choose another" |
| Events in the month view 21 pixels high (the root text size is 14 pixels, so Tailwind's `h-6` is 21), and named without the time they show | Calendar | 2.5.8, 2.5.3 | 24 pixels exactly; the name starts with what is shown and says when after it |
| A label on a plain span beside each contact detail, where it is not allowed | Contacts | 4.1.2 | The label is hidden text inside it |
| The second line of the chosen contact too faint on its tint in the light theme | Contacts | 1.4.3 | A step darker on the chosen row |

After the fixes, axe reports nothing on any of the 40 screens, nothing needs scrolling sideways at 320 pixels, and
reduced motion takes effect both from the device and from Settings.

## What was not covered

- **Screen readers and other assistive technology.** Nothing was tried with NVDA, JAWS, VoiceOver or TalkBack, with
  voice control, or with a switch. Names, roles and states are set throughout, and axe checks that they are well
  formed, but not that the result makes sense when heard.
- **People.** No one with a disability has used Dakiya for this audit. A formal audit would include them.
- **Mail itself.** Messages are shown as their senders wrote them, inside a frame. Their contrast, headings, alt text
  and layout are the sender's; Dakiya cannot fix them. Plain-text messages and the dark recolouring follow the theme.
- **Choices the reader makes.** The accent colour is not checked for contrast (as [limits.md](limits.md) says), and the light and
  dark styles were checked in their default form only.
- **Every state of every screen.** Menus, pop-ups and error messages were checked where the screens above showed them,
  not each one open in turn. The calendar's week and day views, event editing, and the administration console's other
  pages were not visited by the automated run.
- **Drag and drop.** Dragging events in the calendar has a keyboard way to do the same (open the event and change its
  time); swiping list rows on a phone has the same actions as buttons. Neither alternative was tested with assistive
  technology.

## Doing it again

It is part of the tests: the gateway's browser walkthrough ("opens every page…", in
`apps/gateway/src/app.test.ts`) signs in as a person and as an administrator, opens the sign-in page and some 58 pages
of mail, calendar, contacts, Settings and Administration, and runs axe-core (a development dependency of the gateway)
with the WCAG 2.0, 2.1 and 2.2 A and AA rules on each, in the light theme and the dark. Any violation fails the test,
named with the element and what axe says to fix. Build the web app first (`npm run build -w @dakiya/web`), then
restart `dakiya`. Best-practice rules are not part of it, and nothing it does replaces trying Dakiya with a screen
reader.
