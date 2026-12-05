# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Cookies Whatever is a Chrome MV3 extension. The user clicks the toolbar icon and then a button in a cookie banner. That click is saved as a rule and replayed on later visits. DuckDuckGo's `@duckduckgo/autoconsent` is the fallback for sites without a rule.

## Commands

- `npm run build`: esbuild bundles `src/` into `dist/`, copies autoconsent's `rules.json` and `compact-rules.json` into `dist/autoconsent/`, and generates the PNG icons in code (`build.mjs`, no image assets). Load `dist/` unpacked in Chrome.
- `npm test`: builds, then runs `test/e2e.mjs`. This is one script, not a test runner, so you can't pick individual tests. To run a subset, comment out `test(...)` blocks or run `node test/e2e.mjs` directly after a build.
  - `test/e2e.mjs` defaults to **Edge** (`BROWSER=msedge`) because branded Chrome ignores `--load-extension`. Other options are `BROWSER=chromium` (Playwright's Chromium) and `BROWSER_PATH=<exe>`. `HEADED=1` shows the browser window.
  - The test serves `test/fixtures/` on a random port and maps `*.test` to 127.0.0.1 with `--host-resolver-rules`. That makes `shop.test` and `widget.test` different sites. Rules are keyed by hostname and ignore the port, so fixtures need distinct hostnames, not distinct ports.
  - The test can't click the toolbar icon. It starts teaching by calling `globalThis.ccArm()` in the service worker, a hook defined in `background.js`.
- There is no linter or formatter config. The code uses tabs and single quotes.

## Architecture

**Messaging.** `content.js` runs at `document_start` in every frame (`all_frames`, `match_about_blank`, `match_origin_as_fallback`). It talks to `background.js` over `chrome.runtime` messages of two kinds:
- Messages whose `type` starts with `cc:` belong to this extension and get a response through `sendResponse`: `cc:state`, `cc:picked`, `cc:cancel` and `cc:hit` from content; `cc:arm` and `cc:disarm` broadcast from the background.
- Any other type belongs to the autoconsent protocol. Content sends `init`, `eval`, `autoconsentDone` and similar. The background replies with `initResp` and `evalResp`, sent back to the exact `frameId`.

**Teaching.**
- The background tracks the "armed" state per tab in `chrome.storage.session`, because the service worker can be stopped at any time.
- Arming broadcasts `cc:arm` to all frames, including cross-origin iframes. If no frame answers (the tab was open before the extension was installed), the background injects `content.js` with `executeScript` and tries again.
- The picker's capture-phase click listener does **not** call `preventDefault`. It builds the rule synchronously, before the page's own handler removes the banner.

**Rules** (`src/selector.js`, `src/rules.js`).
- `host` is the host of the **frame** where the click happened, not the top page. That is how a `widget.packeta.com` rule works on every shop that embeds the widget. `topHost` is only informational.
- `container` is a fingerprint of the banner: the outermost fixed, sticky, dialog or cookie-named ancestor that has a stable, unique selector. `selector` is relative to the container.
- `hosts` is the chain of open shadow DOM hosts the button sits inside.
- `generic` is set when the anchor (the container, or failing that the first shadow host) matches the consent-word list `BANNER_WORDS`. A generic rule also runs on other hosts wherever its anchor is present.
- `isStableToken` rejects generated ids and classes, such as `c2123`, `btn-x9f3k2` or `css-…`. Attribute selectors listed in `ATTRS` are preferred over classes.
- Teaching the same host and anchor again replaces the earlier rule.

**Storage.**
- Each rule is its own `chrome.storage.sync` key (`r:<id>`), to stay under sync's 8 KB per-item quota.
- Settings are stored under the key `settings`.
- Hit counts and last-used times go to `chrome.storage.local` under `stats`, because sync's write quotas are too small to update on every page load.

**Replay.** Content asks for `cc:state`. The background returns the frame's own rules plus all generic rules. Content then retries on a throttled `MutationObserver` and a 500 ms poll until 20 s after `load`. Each rule clicks at most once per frame per page load.

**Autoconsent integration.**
- The background decides `enabled` in `initResp`. Autoconsent is disabled in a frame when the frame's host already has a user rule, when teaching is armed, or when the site is on the disabled list. That is how user rules win.
- `optOut` uses `filterCompactRules`; `optIn` uses the full `rules.json`.
- Eval rules run as `evalSnippets[snippetId]` in the MAIN world through `chrome.scripting.executeScript`. `node_modules/@duckduckgo/autoconsent/dist/addon-mv3/` contains the upstream reference implementation of this protocol.

## Repo conventions

- `dist/` and `node_modules/` are gitignored.
