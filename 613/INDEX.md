# Issue #613 screenshots: built screens beside the board

Each screen has four files: the built screen in light and in dark, and the matching board frame in
light and in dark. The built screens are the shipped Svelte components rendered by the visual
gallery's new board cases (`tests/visual/app/cases/board613.ts`, captured by `pnpm visual --only
b613`, device scale 2, dark frames with a dark system appearance). The sign-in panel steps use the
shipped panel and stylesheet over the shipped screen, driven by a fixed stand-in for the controller
(as the panel's layout harness does). The board frames were rendered from the private board's
`.dc.html` files with a small local stand-in for the board runtime (its `support.js` is not in the
private copy): it expands the board's parts, conditions and lists and swaps the board's uploaded
site logos for the same logos the app inlines. Sample data only (`you@example.com`, `$9.99`).

Notes that apply to every pair:

- The board draws no device chrome. The built captures carry the review harness's frame: rounded
  corners on iPhone, a title bar on the Mac app, a tab bar on Chrome Settings.
- "Synced · Today at …" shows a sync five minutes before the capture; the board's sample says
  2:10 PM.
- The board uses its own hex values; the app uses its design tokens where they differ (the issue's
  rule). The visible case is the light success green (#145a38 in the app, #167a40 on the board).
- The Settings captures leave out the usage-data card under Help: the hosts draw it themselves,
  #613 did not change it, and the component's own sharing card has different words, so it is
  omitted rather than drawn wrong.
- Where the panel opens on a field (email, code), the field has the engine's focus ring because the
  panel focuses it on open, and the main button is disabled until the field is valid. The board
  draws neither. Both are today's behavior.

| # | Screen | Built, light | Built, dark | Board | Visible difference |
|---|---|---|---|---|---|
| 01 | iPhone app, Still Pro screen | 01-iphone-pro-screen-light.png | 01-iphone-pro-screen-dark.png | 01-board-iphone-pro-screen.png, 01-board-iphone-pro-screen-dark.png | None in what #613 changed (no intro, logo headings "{Site} Blocking", two-line button). The button and links sit at the foot of the screen, where they are today; the board draws them right under the list. The list is the real control list (all five YouTube controls); the board shows a sample. |
| 02 | Mac app, Still Pro screen | 02-mac-pro-screen-light.png | 02-mac-pro-screen-dark.png | 02-board-mac-pro-screen.png, 02-board-mac-pro-screen-dark.png | Same as 01: footer position and full list. |
| 03 | iPhone app, sign-in email step | 03-iphone-sign-in-email-light.png | 03-iphone-sign-in-email-dark.png | 03-board-iphone-sign-in-email.png, 03-board-iphone-sign-in-email-dark.png | Panel matches row for row. Behind it, the Still Pro screen's button is at the foot (see 01). Focus ring and disabled Send code (see notes). |
| 04 | iPhone app, sign-in code step | 04-iphone-sign-in-code-light.png | 04-iphone-sign-in-code-dark.png | 04-board-iphone-sign-in-code.png, 04-board-iphone-sign-in-code-dark.png | Panel matches, including the one prompt line and no "Use a different email". Same background, focus and disabled-button notes as 03. |
| 05 | Mac app, sign-in email step | 05-mac-sign-in-email-light.png | 05-mac-sign-in-email-dark.png | 05-board-mac-sign-in-email.png, 05-board-mac-sign-in-email-dark.png | As 03. |
| 06 | Mac app, sign-in code step | 06-mac-sign-in-code-light.png | 06-mac-sign-in-code-dark.png | 06-board-mac-sign-in-code.png, 06-board-mac-sign-in-code-dark.png | As 04. |
| 07 | Chrome and Firefox, sign-in email step with the notice | 07-browser-sign-in-email-light.png | 07-browser-sign-in-email-dark.png | 07-board-browser-sign-in-email.png, 07-board-browser-sign-in-email-dark.png | Panel matches: the notice sits between the field and Send code, no separate notice step, no Buy without an account. The Settings page behind is 432px wide (today's width); the board draws 400px. |
| 08 | Chrome and Firefox, sign-in code step | 08-browser-sign-in-code-light.png | 08-browser-sign-in-code-dark.png | 08-board-browser-sign-in-code.png, 08-board-browser-sign-in-code-dark.png | Panel matches. Page width as 07. |
| 09 | Chrome and Firefox, price step | 09-browser-price-step-light.png | 09-browser-price-step-dark.png | 09-board-browser-price-step.png, 09-board-browser-price-step-dark.png | Matches: heading, one-line "$9.99  One-time payment · Lifetime access", Get Still Pro, "Checkout opens in a new tab.", Cancel. Get Still Pro shows a focus ring because focus moves to it when the step appears (#613 D). |
| 10 | Chrome and Firefox, price step waiting | 10-browser-price-step-waiting-light.png | 10-browser-price-step-waiting-dark.png | 10-board-browser-price-step-waiting.png, 10-board-browser-price-step-waiting-dark.png | Matches: "Waiting for checkout…" at 0.6 opacity, the other rows unchanged. |
| 11 | iPhone app, Settings signed out | 11-iphone-settings-signed-out-light.png | 11-iphone-settings-signed-out-dark.png | 11-board-iphone-settings-signed-out.png, 11-board-iphone-settings-signed-out-dark.png | Matches: Still Pro card without Restore purchase, links box without the printed support address. Site rows show their expand arrows (today's UI; the board's iPhone frames omit them). Usage card omitted (see notes). |
| 12 | iPhone app, Settings signed in | 12-iphone-settings-signed-in-light.png | 12-iphone-settings-signed-in-dark.png | 12-board-iphone-settings-signed-in.png, 12-board-iphone-settings-signed-in-dark.png | Matches: "Synced · {time}" with the check on the heading row, address below, Sign out and Delete account as the links box's third row. Expand arrows and usage card as 11. |
| 13 | iPhone app, Settings signed in with Still Pro | 13-iphone-settings-still-pro-light.png | 13-iphone-settings-still-pro-dark.png | 13-board-iphone-settings-still-pro.png, 13-board-iphone-settings-still-pro-dark.png | Matches: the "Still Pro User" tag at the right of the address row. Expand arrows and usage card as 11. |
| 14 | Mac app, Settings signed out | 14-mac-settings-signed-out-light.png | 14-mac-settings-signed-out-dark.png | 14-board-mac-settings-signed-out.png, 14-board-mac-settings-signed-out-dark.png | As 11. |
| 15 | Mac app, Settings signed in | 15-mac-settings-signed-in-light.png | 15-mac-settings-signed-in-dark.png | 15-board-mac-settings-signed-in.png, 15-board-mac-settings-signed-in-dark.png | As 12. |
| 16 | Mac app, Settings signed in with Still Pro | 16-mac-settings-still-pro-light.png | 16-mac-settings-still-pro-dark.png | 16-board-mac-settings-still-pro.png, 16-board-mac-settings-still-pro-dark.png | As 13. |
| 17 | Chrome and Firefox, Settings signed out | 17-browser-settings-signed-out-light.png | 17-browser-settings-signed-out-dark.png | 17-board-browser-settings-signed-out.png, 17-board-browser-settings-signed-out-dark.png | Matches: links box is Setup guide, Privacy policy, Contact support, with no printed support address. Page width as 07; usage card omitted. |
| 18 | Chrome and Firefox, Settings signed in | 18-browser-settings-signed-in-light.png | 18-browser-settings-signed-in-dark.png | 18-board-browser-settings-signed-in.png, 18-board-browser-settings-signed-in-dark.png | Matches: status on the heading row, Sign out and Delete account under Contact support. Page width and usage card as 17. |
| 19 | Chrome and Firefox, Settings signed in with Still Pro | 19-browser-settings-still-pro-light.png | 19-browser-settings-still-pro-dark.png | 19-board-browser-settings-still-pro.png, 19-board-browser-settings-still-pro-dark.png | Matches: tag at the right of the address row; YouTube open with two extras on, as the board draws it. Page width and usage card as 17. |
| 20 | Chrome popup, signed in | 20-chrome-popup-signed-in-light.png | 20-chrome-popup-signed-in-dark.png | 20-board-chrome-popup-signed-in.png, 20-board-chrome-popup-signed-in-dark.png | Matches the sync box (status on the heading row, 14px address). Site rows show expand arrows (today's UI). |
| 21 | Safari on Mac, popup signed in | 21-safari-mac-popup-signed-in-light.png | 21-safari-mac-popup-signed-in-dark.png | 21-board-safari-mac-popup-signed-in.png, 21-board-safari-mac-popup-signed-in-dark.png | Matches, including "Opens the Still app" under Get Still Pro. |
| 22 | Safari on iPhone, Still menu signed in | 22-safari-iphone-menu-signed-in-light.png | 22-safari-iphone-menu-signed-in-dark.png | 22-board-safari-iphone-menu-signed-in.png, 22-board-safari-iphone-menu-signed-in-dark.png | Matches. The capture is inside the review harness's Safari sheet (page strip and grabber on top); the board draws the menu alone. |

No built screen deviated from the board in a way the issue's values rule out, so no product code
changed for the screenshots.
