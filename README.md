# Cookies Whatever

A Chrome and Firefox extension that clicks cookie-consent buttons for you, using rules **you** teach it.

1. Click the toolbar icon (the badge shows **PICK** and a hint appears at the top of the page).
2. Click the button you want in the cookie banner ("Reject all", "Souhlasím", …). The click still goes through to the page.
3. The extension guesses whether the button **Rejects** or **Accepts** cookies from its text (in English, Czech, Slovak, German, French, Spanish, Italian, Dutch and Polish). Only when it can't guess, a bar at the top of the page asks you. You can change it in the options page.
4. From then on that button is clicked automatically.

Some banners have Reject only behind a "Settings" button. Just keep clicking: a click on Settings, Preferences or a switch keeps teaching ("Step 2: click the next button…"), and the click that decides (Reject all, Accept all, Save my choices) ends it. **Done** in the hint, **Esc** or the toolbar icon end it with the clicks so far. All the clicks are saved as one rule and replayed in order. Switches (checkboxes, `role=switch`) are stored with the state you left them in and are only clicked on replay when their state differs. Save after switching everything off counts as Reject. All the clicks must be in the same frame; a rule has at most six.

It works inside iframes. For example, the Packeta pickup-point widget on itoner.cz is a `widget.packeta.com` iframe with its own CookieFirst banner.

Sites you haven't taught fall back to DuckDuckGo's [autoconsent](https://github.com/duckduckgo/autoconsent) (MPL-2.0), which knows many consent platforms (CMPs). Your own rules always win.

## Install

Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/mpfoaecpkhhklhakegifpejailemhmnj) (Chrome and Edge), or build it yourself:

```
npm install
npm run build
```

Then open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick the `dist/` folder.

For Firefox (140 or newer), the build also writes `dist-firefox/`: the same code with a Firefox manifest (an event-page background, the add-on id `cookies-whatever@vrana.cz` and data-collection declarations). Load it from `about:debugging` → This Firefox → **Load Temporary Add-on…** (pick `dist-firefox/manifest.json`), or zip its contents for addons.mozilla.org. Check it first with `npx web-ext lint --source-dir dist-firefox`.

## How rules work

A rule stores:

- `host` – the host of the **frame** the banner lives in, not the top page. A rule for `widget.packeta.com` therefore works on every shop that embeds the widget.
- `container` – a fingerprint of the banner, e.g. `#cookie-consent` or `dialog.cookiefirst-root`, found by walking up from the clicked button to the outermost fixed/sticky, dialog or cookie-named ancestor.
- `selector` – the button, relative to the container. It prefers ids and `data-testid` / `data-selector` / `aria-label`-style attributes, and skips generated class names (`c2123`, `btn-x9f3k2`, `css-…`).
- `text` – the button's text, used as a fallback when the selector no longer matches.
- `hosts` – a chain of shadow hosts, for banners rendered in an open shadow DOM.
- `action` – `reject` or `accept`, what the button does. Your own rules always click what you taught; the action matters for sharing.
- `next` – for a rule taught with several clicks, the further steps in order, each with its own `container`, `hosts`, `selector` and `text`, and `checked` for a switch. On replay each step waits up to 10 s for its button to appear.
- `generic` – set when the container name looks consent-related. The rule is then also applied on **any** site where that container appears, so teaching one CookieFirst or Eshop-rychle banner covers every site that uses it. You can untick this in the options page.

After teaching, a bar at the top shows what was remembered and lets you switch Accept/Reject, or *Forget* the rule if the click was a mistake.

After a page loads, rules are retried on DOM changes for up to 20 s after the `load` event. Each rule clicks at most once per frame per page load.

You can teach both Accept and Reject for one banner: teach one, then click the icon on the site again and teach the other. Teaching the same action again replaces the earlier rule. Where both are known, *Prefer to click* picks one (*Reject or Accept* picks Reject, *Accept or Reject* Accept); a banner with only one taught action keeps clicking it whatever the preference.

Rules are stored in `chrome.storage.sync`, so they follow your Chrome profile. Hit counts are stored locally.

## Shared rules

Rules are shared between users through a small PHP/MariaDB server (`server/`, running at `cookies.vrana.cz`).

- **Votes.** Every rule you teach is uploaded as your vote. A rule's vote count is the number of different users who taught the same button: same frame host, banner container and selector (and the same further steps). Deleting or re-teaching a rule withdraws your vote. For a generic rule, votes from all sites with the same banner and button add up.
- **Accept or Reject.** Each vote also says whether the button rejects or accepts. A shared rule's action is the majority of its votes (none on a tie).
- **What to click.** Options → *Prefer to click* Reject (default), Accept, Reject or Accept, or Accept or Reject. It also picks between your own Accept and Reject rules where you taught both. With Reject, only rules voted as reject are used and only reject votes count toward the threshold; Accept works the same way. The two "or" options count all votes and use the first-named action where a site has rules for both, the other one otherwise, so the banner goes away either way. The preference also drives the autoconsent fallback: opt out, or opt in for Accept and Accept or Reject.
- **Generic.** A shared rule is generic when its banner container looks consent-related **and** at least half of its voters kept *Generic* ticked.
- **Applying.** Options → *Apply a shared rule once at least N different users taught it* (default 2). Your own rules always win over shared ones.
- **Existing rules.** Rules taught before sharing existed, or before Accept/Reject, are classified from their text and uploaded at startup and on every sync. A rule whose action can't be guessed is uploaded once you choose Accept or Reject in the options page.
- **Reporting.** If a shared rule clicks the wrong thing, right-click the toolbar icon → *Report a wrong click by a shared rule* and pick why (it accepted instead of rejecting, rejected instead of accepting, clicked something else, broke the page), or use *Report…* in the options page's shared rules list. The rule stops applying for you at once (*Use again* undoes that). Once 3 users have reported a rule, the server stops handing it out until the admin blocks it or dismisses the reports. Where the DuckDuckGo autoconsent fallback clicked the wrong thing or missed the popup, the same menu offers *Report … DuckDuckGo autoconsent…* instead, which opens a prefilled issue in the [autoconsent repository](https://github.com/duckduckgo/autoconsent/issues) for you to check and submit.
- **Firefox.** Firefox requires opt-in consent before an extension sends browsing data, so sharing starts off there: the options page opens after install, and ticking *Share the rules I teach* shows Firefox's own consent prompt (data types `browsingActivity` and `websiteActivity`, both optional). Nothing is uploaded until it is granted. Using shared rules needs no consent, since it only downloads.
- **Privacy.**
  - Users are random 128-bit IDs, stored in `chrome.storage.sync`, so your devices count as one user.
  - A report contains only the rule's key (a hash of the rule), the reason and the ID.
  - An upload contains only the frame host, the container and button selectors, the button text (for each step of a multi-step rule), Accept/Reject, the generic flag and the ID. The page URL and the top-level site are never sent.
  - Hosts that look private (IP addresses, `localhost`, single-label names, `.local`, `.lan`, `.internal`, …) are never uploaded.
  - The rule list is downloaded as a whole every 6 hours and on "Sync now", so the server never learns which sites you visit.
  - The server stores dates only, never times. It keeps IP addresses only as a keyed hash for one day, for rate limiting.
- **Safety.** Rules never click destructive buttons (Drop, Delete, Log out, Pay…, see `server/danger.json`), buttons that ask for confirmation, or a button submitting a form with fields to fill. Teaching such a click doesn't remember it. A shared rule clicks only a button that looks like part of a consent banner. The server refuses votes for such buttons and for public suffixes (`co.uk`, `github.io`…, by the Public Suffix List; `npm run psl` refreshes it).
- **Admin.** `admin.php` lists rules with their votes, voters and open reports. From there you can block a single rule, block a user, which ignores all of their votes, or dismiss a rule's reports. *N reported* lists the rules waiting for a decision; a new report also sends an email to `report_email` (at most one a day per rule).

### Server deployment

1. Point the document root of `cookies.vrana.cz` at `server/public/`. `lib.php` and `config.php` stay one level up, outside the web root. `index.html` is the public page about the extension, including the privacy policy (`#privacy`) that the extension stores ask for.
2. Create the database `vr_cookies` and import `server/schema.sql`.
3. Copy `server/config.sample.php` to `server/config.php` and fill in the DB credentials, `admin_password_hash` (`php -r "echo password_hash('…', PASSWORD_DEFAULT);"`) a random `ip_secret`, and `report_email` / `admin_url` for report emails (PHP `mail()`).
4. Requires PHP 8.1+ with `pdo_mysql`.

Upgrading an existing database: run the scripts in `server/migrations/` that haven't been applied yet, in order (e.g. `001-vote-action-generic.sql` adds Accept/Reject and the generic flag to votes, `002-rule-next-steps.sql` adds the further steps of multi-step rules, `003-reports.sql` adds reports of wrong rules, `004-enums.sql` turns `votes.action` and `rate.kind` into ENUMs).

The admin page has no CSRF tokens. Instead, every POST must carry `Sec-Fetch-Site: same-origin`, and the session cookie is `SameSite=Strict`. The web server's own access logs on vrana.cz are outside this code.

## UI

- **Toolbar icon**: start teaching, or end it (saving the clicks so far). **Esc** does the same. After something is clicked on the page, by teaching, a rule or the fallback, the icon shows what: a red ✗ for Reject or a green ✓ for Accept. The badge shows `PICK` while teaching, `OK` when a rule is saved whose action isn't known yet, `✓` when something was handled with an unknown action, `off` when the site is disabled, and `×` when the page can't be scripted.
- **Right-click the icon**: forget the rules learned on this site, disable or enable the extension on this site, or open Options.
- **Options page**: view, edit and delete rules (including Accept/Reject), export and import JSON, what to click on untaught sites, sharing, the shared rules list, autoconsent settings (on/off, heuristics) and the list of disabled sites.

## Development

```
npm test
```

This builds `dist/` and `dist-firefox/`, runs the unit tests in `test/unit.mjs`, then `test/e2e.mjs` and `test/firefox.mjs`. The test starts a local server with fixture sites (`shop.test` embedding `widget.test`, and others), loads the extension in a real browser and checks teaching, replay, generic matching, shadow DOM, cancel and re-teaching.

Branded Chrome ignores `--load-extension`, so the test defaults to **Edge** (`BROWSER=msedge`). Use `BROWSER=chromium` for Playwright's Chromium (`npx playwright install chromium`), or `BROWSER_PATH=…` for any other binary.

`test/firefox.mjs` drives an installed Firefox (`FIREFOX_PATH`, default `C:\Program Files\Mozilla Firefox\firefox.exe`; skipped if missing) over WebDriver BiDi with no extra packages. It installs `dist-firefox/` temporarily and checks teaching in a cross-origin iframe, replay, generic rules and that nothing is uploaded without data consent.

The server and sharing tests run when `server/config.php` exists, using its credentials on the database `test_db_name` (default: `db_name` with `_test` appended, e.g. `vr_cookies_test`), which `php server/test.php` creates if missing. `CW_DB_USER`, `CW_DB_PASS`, `CW_DB_HOST` and `CW_DB_NAME` override them, or run the tests without a config.php. The database name must end in `_test`. The run starts with `php server/test.php`, which recreates the tables; tests never send report mail. The extension tests then use `php -S` serving `server/public/`. Test browsers resolve `cookies.vrana.cz` to nothing, so they can never reach production.

Files:

- `src/content.js` – runs in every frame: the picker, rule replay, and the autoconsent client.
- `src/background.js` – teaching state, badge, context menu, and the autoconsent backend (rule bundle, main-world eval).
- `src/selector.js` – turns a clicked element into a rule and resolves a rule back to an element.
- `src/action.js` – guesses Accept or Reject from a button's text and attributes, and recognizes destructive buttons (`server/danger.json`).
- `src/rules.js` – storage, host matching, import and export.
- `src/share.js` – random ID, the vote/unvote/report upload queue, reported rules, downloading shared rules, and merging them into replay.
- `src/issue.js` – the prefilled GitHub issue for reporting the autoconsent fallback.
- `server/` – the PHP API (`public/api.php`), admin (`public/admin.php`), logic (`lib.php`), schema and CLI test.
- `src/options.*` – the options page.

## License

MIT, see [LICENSE](LICENSE). The bundled [autoconsent](https://github.com/duckduckgo/autoconsent) code and rules stay under MPL-2.0; its license is copied to `dist/autoconsent/LICENSE`.
