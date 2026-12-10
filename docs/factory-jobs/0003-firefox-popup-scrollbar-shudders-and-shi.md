# Job 0003: Firefox popup: scrollbar shudders and shifts when a site section is expanded

The dark-mode test closed YouTube and cleared the remembered section, then expected YouTube to reopen expanded. The test now leaves YouTube expanded before closing the toolbar popup and keeps the original restore assertion. The factory’s Firefox measurements showed that reserving scrollbar space prevented the 15px sideways shift, while vertical overflow still toggled during some transitions.

- Started from: https://github.com/ZackC-1/still-app/issues/580
- Pull request: https://github.com/ZackC-1/still-app/pulls?q=is%3Apr+head%3Afactory%2F0003-firefox-popup-scrollbar-shudders-and-shi
- Date: 2026-12-10
- Risk: medium
- Built on: `main` at commit `eb051b5b2141`
- The exact plan that was built: [0003-firefox-popup-scrollbar-shudders-and-shi.spec.md](0003-firefox-popup-scrollbar-shudders-and-shi.spec.md)

## Models used

- claude-fable-5-2: 1 calls, 3.2M tokens in, 35k tokens out (so far)
- claude-opus-5-5: 5 calls, 32.0M tokens in, 203k tokens out (so far)
- gpt-6.2-sol (fast): 2 calls, 13.3M tokens in, 37k tokens out (so far)

## Owner notes

None.
