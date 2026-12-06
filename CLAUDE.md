# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Cookies Whatever is a Chrome and Firefox MV3 extension. The user clicks the toolbar icon and then a button in a cookie banner. That click is saved as a rule and replayed on later visits. DuckDuckGo's `@duckduckgo/autoconsent` is the fallback for sites without a rule.

## Commands

- `npm run build`: esbuild bundles `src/` into `dist/`, copies autoconsent's `rules.json` and `compact-rules.json` into `dist/autoconsent/`, and generates the PNG icons in code (`build.mjs`, no image assets). Load `dist/` unpacked in Chrome. It then zips `dist/` and `dist-firefox/` into `cookies-whatever-chrome.zip` and `cookies-whatever-firefox.zip` for uploading to the stores (a small ZIP writer in `build.mjs`).
- `npm test`: builds, runs `test/unit.mjs` (pure functions, no browser), then `test/e2e.mjs` and `test/firefox.mjs`. Each is one script, not a test runner, so you can't pick individual tests. To run a subset, comment out `test(...)` blocks or run a file directly after a build.
  - `test/e2e.mjs` defaults to **Edge** (`BROWSER=msedge`) because branded Chrome ignores `--load-extension`. Other options are `BROWSER=chromium` (Playwright's Chromium) and `BROWSER_PATH=<exe>`. `HEADED=1` shows the browser window.
  - The test serves `test/fixtures/` on a random port and maps `*.test` to 127.0.0.1 with `--host-resolver-rules`. That makes `shop.test` and `widget.test` different sites. Rules are keyed by hostname and ignore the port, so fixtures need distinct hostnames, not distinct ports.
  - The test can't click the toolbar icon. It starts teaching by calling `globalThis.ccArm()` in the service worker, a hook defined in `background.js`.
  - The server and sharing tests run when `server/config.php` exists (or `CW_DB_USER` is set). With `CW_TEST` set (by `server/test.php` and `test/e2e.mjs`), `config()` uses config.php's credentials on `test_db_name`, default `db_name` + `_test`, and clears `report_email`; `CW_DB_*` variables still override. The name must end in `_test`; `server/test.php` creates the database if missing. The run first does `php server/test.php`, which drops and recreates the tables, then starts `php -S` on `server/public/`. Test browsers map `cookies.vrana.cz` to `~NOTFOUND`, and `launch()` points `serverUrl` at the local server.
  - `globalThis.ccSync()` in the service worker flushes queued votes and downloads the shared rules.
  - `globalThis.ccMenu(menuItemId, tabId)` runs a toolbar context menu item, e.g. `report:accepted`; tests can't open the menu.
  - `npm run build` also writes `dist-firefox/`: a copy of `dist/` with a Firefox manifest generated in `build.mjs` (`background.scripts`, gecko id, `strict_min_version` 140, `data_collection_permissions`).
  - `test/firefox.mjs` is a minimal WebDriver BiDi client (Node's built-in WebSocket) for the installed Firefox, not Playwright, which cannot load Firefox extensions. BiDi cannot navigate to `moz-extension:`; the test uses the options tab the extension opens on install, and needs `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` to evaluate there. Clicks inside a cross-origin iframe must target the iframe's own browsing context. `*.test` hosts are mapped with the `network.dns.localDomains` pref.
- `php server/test.php` runs the server tests on their own, with the same settings.
- There is no linter or formatter config. The code uses tabs and single quotes.

## Architecture

**Messaging.** `content.js` runs at `document_start` in every frame (`all_frames`, `match_about_blank`, `match_origin_as_fallback`). It talks to `background.js` over `chrome.runtime` messages of two kinds:
- Messages whose `type` starts with `cc:` belong to this extension and get a response through `sendResponse`: `cc:state`, `cc:step`, `cc:finish`, `cc:cancel`, `cc:hit`, `cc:unsafe`, `cc:setAction` and `cc:forget` from content; `cc:arm`, `cc:recording` and `cc:disarm` broadcast from the background; `cc:saved` and `cc:hint` sent from the background to the top frame (frameId 0).
- Any other type belongs to the autoconsent protocol. Content sends `init`, `eval`, `autoconsentDone` and similar. The background replies with `initResp` and `evalResp`, sent back to the exact `frameId`.

**Teaching.**
- The background tracks the "armed" state per tab in `chrome.storage.session`, because the service worker can be stopped at any time.
- Arming broadcasts `cc:arm` to all frames, including cross-origin iframes. If no frame answers (the tab was open before the extension was installed), the background injects `content.js` with `executeScript` and tries again.
- The picker's capture-phase click listener does **not** call `preventDefault`. It builds the rule synchronously, before the page's own handler removes the banner.
- **Multi-step.** Each click while armed is a `cc:step` with a `kind` from `classifyStep()` (`accept`, `reject`, `save`, `settings`, `''`) or `toggle` for a switch (stored as `checked`, its state after the click). The background collects the steps in `rec:<tabId>` in `chrome.storage.session`, one at a time through `serially()`, and keeps teaching (`cc:recording` updates the hint) until a decisive kind (`accept`/`reject`/`save`), `MAX_STEPS`, Done or an unknown click whose banner disappeared (`cc:finish`), Esc (`cc:cancel`), the icon, or a navigation. `finishTeaching()` saves the first step as the rule and the rest as `next`. Steps must all come from the frame of the first click.
- The rule's `action` (`reject`, `accept` or `''` when unknown) comes from `actionOfSteps()`: the last click if it decides, or Save after switches all set off (reject) or on (accept). One-click rules thus use `guessAction()` in `src/action.js`, from the button text, then from its attributes. Only when it is `''`, the background sends `cc:saved` to the top frame, which shows a shadow-DOM bar asking Accept or Reject (`cc:setAction`). The bar (also shown after a guessed action) has Forget, which deletes the rule (`cc:forget`).

**Rules** (`src/selector.js`, `src/rules.js`).
- `host` is the host of the **frame** where the click happened, not the top page. That is how a `widget.packeta.com` rule works on every shop that embeds the widget. `topHost` is only informational.
- `container` is a fingerprint of the banner: the outermost fixed, sticky, dialog or cookie-named ancestor that has a stable, unique selector. `selector` is relative to the container.
- `hosts` is the chain of open shadow DOM hosts the button sits inside.
- `generic` is set when the anchor (the container, or failing that the first shadow host) matches the consent-word list `BANNER_WORDS`. A generic rule also runs on other hosts wherever its anchor is present.
- `isStableToken` rejects generated ids and classes, such as `c2123`, `btn-x9f3k2` or `css-…`. Attribute selectors listed in `ATTRS` are preferred over classes.
- A banner (`bannerOf()`: host + anchor) has at most one own rule per action. Teaching it again replaces the rule with the same action, an unknown action (`''`) only another unknown one (`replacedBy()`); answering Accept/Reject in the bar does the same. `pickOwn()` in `rulesFor()` replays one of them where both actions exist: `preferredAction(choice)`.

**Safety.** No rule may click a destructive button, such as Drop in a database admin (`unsafeReason()` in `src/selector.js`):
- Never clicked:
  - a button whose text or `dangerAttrsOf()` match `server/danger.json` (`isDangerous()` in `src/action.js`);
  - one asking for confirmation;
  - a submit button of a form with visible fields to fill, unless it is inside a consent-named ancestor.
- The picker doesn't record such a click (`cc:unsafe`; the background answers with `cc:hint`). The click itself still goes through to the page.
- Replay skips such an element for own rules too.
- Shared rules (`s:` ids) come from strangers, so they also need `consentLike()`: a consent word in the element's text or attributes, a switch, or a consent-named ancestor.
- The server refuses votes whose text or selector (ids and attribute values, not classes) match `danger.json`. It also refuses a rule host that is a public suffix (`server/public_suffix_list.dat`, ICANN and private sections; refresh with `npm run psl`), an IP address or an intranet name. `exportRules()` skips stored rules that fail these checks.
- `danger.json` is the single list for both sides (esbuild bundles it into the extension).

**Storage.**
- Each rule is its own `chrome.storage.sync` key (`r:<id>`), to stay under sync's 8 KB per-item quota.
- Settings are stored under the key `settings`.
- Hit counts and last-used times go to `chrome.storage.local` under `stats`, because sync's write quotas are too small to update on every page load.

**Toolbar icon.** `done:<tabId>` in `chrome.storage.session` holds `{action, by}` of the last click on the page (teaching, `cc:hit` with the rule's action, `autoconsentDone`; `by` is `shared`, `own` or `autoconsent`, the latter with its `cmp` and `cosmetic`), cleared on navigation. `refreshBadge()` then sets the per-tab icon `icons/{accept,reject}-{16,32}.png` (drawn in `build.mjs`), or the `✓` badge when the action is unknown.

**Replay.** Content asks for `cc:state`. The background returns the frame's own rules plus all generic rules. Content then retries on a throttled `MutationObserver` and a 500 ms poll until 20 s after `load`. Each rule clicks at most once per frame per page load. The `next` steps of a rule follow in order, each within `STEP_TIMEOUT` of the previous one; a switch is clicked only when its state differs from `checked`. A click made before `load` is repeated once, `LATE_RETRY` after `load`, if its element is still visible and the next step has not appeared: server-rendered banners are visible before the scripts at the end of the page bind their handlers (e.g. jQuery delegated `$(document).on('click', ...)`).

**Autoconsent integration.**
- The background decides `enabled` in `initResp`. Autoconsent is disabled in a frame when the frame's host already has a user rule, when teaching is armed, or when the site is on the disabled list. That is how user rules win.
- The setting `choice` (`reject` | `accept` | `any` = Reject or Accept | `accept-any` = Accept or Reject) picks `optIn` when `preferredAction()` is accept, otherwise `optOut`. `eitherAction()` is true for the two "or" values. `optOut` uses `filterCompactRules`; `optIn` uses the full `rules.json`. The old `autoAction` setting is migrated in `getSettings()`.
- Eval rules run as `evalSnippets[snippetId]` in the MAIN world through `chrome.scripting.executeScript`. `node_modules/@duckduckgo/autoconsent/dist/addon-mv3/` contains the upstream reference implementation of this protocol.

**Shared rules** (`src/share.js`, `server/`).
- **Rule identity.** A rule is identified by `ruleKey`: sha256 of `JSON.stringify([host, container||'', hosts, selector||'', selector ? '' : text])`, with the `next` steps (`stepKey()`) appended only when there are any, so one-click keys are unchanged. PHP `ruleKey()` in `server/lib.php` must produce the same hash; its `json_encode` flags are chosen for that, and `server/test.php` checks fixed test vectors. Change both together.
- **Uploading.** Uploads are driven entirely by `chrome.storage.onChanged` on `r:*` keys (`onStorageChanged`), not by the code paths that teach, delete or edit rules:
  - a new or changed rule is voted for
  - when a rule marked `shared` is removed or its key changes, the old key is unvoted.
  - a vote carries `action` and `generic`; a change of either re-votes. Only rules with an action are shareable.
  - `syncNow()` (startup, alarm, "Sync now", `ccSync`) first runs `migrateActions()` (guesses `action` for rules stored without one) and `queueUnshared()` (votes for rules not yet `shared`), then flushes and downloads.
  - Ops are queued in `chrome.storage.local` under `pending`. A vote and an unvote for the same key that are both still queued cancel out. After a successful vote the rule gets `shared: true`; that write changes nothing in the key, so it does not trigger another vote.
- **Downloading.** The whole list is fetched (an `alarms` sync every 6 h, plus "Sync now") into `chrome.storage.local` under `shared`.
- **Merging.** `rulesFor()` in the background merges the user's own rules with `applicableShared()`:
  - a shared rule for the frame's host applies when `effectiveVotes(rule, choice) ≥ minVotes` (for `reject`/`accept`: the votes for that action, only if it is the majority action; for `any`/`accept-any`: all votes) and the user has no own rule for that host. With an "or" choice, a host's rules of the preferred action push out those of the other one.
  - a shared generic rule applies when `genericVotes ≥ minVotes`, its action matches `choice` (unless an "or" choice), and the user has no own rule with the same anchor.
  - Shared rules get the id `s:<key>`. A qualifying shared rule also disables autoconsent in that frame.
- **Reports.** A user reports a shared rule that clicked wrong, with one reason of `REPORT_REASONS` (`accepted`, `rejected`, `wrong`, `broke`; the server's `reports.reason` ENUM must match):
  - from the toolbar context menu: `markDone()` keeps the key of the last shared rule that clicked on the page in `done:<tabId>` as `shared`, and `refreshMenu()` enables the `report` item for the active tab only then (context menus are global); otherwise `reportMenuItems()` shows a disabled `report` titled for an own rule, or `reportDdg` instead
  - or from the options page's shared rules table (`cc:report`).
  - `reportShared()` stores the key in `chrome.storage.sync` under `reported` (`{key: reason}`, newest 100), which `applicableShared()` skips, and queues a `report` op in the same `pending` queue as votes (never cancelled by vote/unvote). Reports need Firefox consent like uploads, but not `settings.share`. "Use again" (`cc:unreport`) only removes the local entry.
  - Autoconsent's clicks (or a popup it missed, where it runs) are not ours: the `reportDdg` menu item opens a prefilled new issue at github.com/duckduckgo/autoconsent (`autoconsentIssueUrl()` in `src/issue.js`, host only, never the page address). The user submits it there.
  - Server: `report()` in `server/lib.php` stores one report per user and rule; `exportRules()` hides a rule with `REPORTS_TO_HIDE` open (not dismissed) reports from non-blocked users. The first report of a rule each day mails `report_email`. The admin blocks the rule or dismisses its reports (`?reported=1`).
- **Server side.** `rules.generic` means the anchor matches `BANNER_WORDS` (eligible); the PHP copy of that list must stay in sync with `src/selector.js`. Each vote stores its own `action` and `generic`. `exportRules()` exports the majority action (`''` on a tie) with `accept`/`reject` counts, and `generic` = eligible and at least half the voters want it. Blocked rules and votes from blocked users are excluded.
- **Schema changes** go into `server/schema.sql` and also into a new numbered script in `server/migrations/` for the deployed database.
- **Firefox data consent.** Uploads need `settings.share` and, in Firefox, the optional `data_collection` permissions in `DATA_COLLECTION` (`consentGranted()`/`sharingAllowed()` in `src/share.js`; the list must match `build.mjs`). Chrome has no `data_collection` in `permissions.getAll()`, so it is always allowed there. The options page requests consent from the Share checkbox's change handler (user gesture), and the background opens the options page on install when consent exists.
- **Messages from the options page.** `cc:syncNow`, `cc:newUserId`, `cc:report` and `cc:unreport` are accepted only from `options.html`, which has no content-script frame.

## Repo conventions

- `dist/`, `dist-firefox/`, `*.zip`, `node_modules/` and `server/config.php` are gitignored.
