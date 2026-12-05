# Cookies Whatever

A Chrome extension that clicks cookie-consent buttons for you, using rules **you** teach it.

1. Click the toolbar icon (the badge shows **PICK** and a hint appears at the top of the page).
2. Click the button you want in the cookie banner ("Reject all", "Souhlasím", …). The click still goes through to the page.
3. From then on that button is clicked automatically.

It works inside iframes. For example, the Packeta pickup-point widget on itoner.cz is a `widget.packeta.com` iframe with its own CookieFirst banner.

Sites you haven't taught fall back to DuckDuckGo's [autoconsent](https://github.com/duckduckgo/autoconsent) (MPL-2.0), which knows many consent platforms (CMPs). Your own rules always win.

## Install

```
npm install
npm run build
```

Then open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick the `dist/` folder.

## How rules work

A rule stores:

- `host` – the host of the **frame** the banner lives in, not the top page. A rule for `widget.packeta.com` therefore works on every shop that embeds the widget.
- `container` – a fingerprint of the banner, e.g. `#cookie-consent` or `dialog.cookiefirst-root`, found by walking up from the clicked button to the outermost fixed/sticky, dialog or cookie-named ancestor.
- `selector` – the button, relative to the container. It prefers ids and `data-testid` / `data-selector` / `aria-label`-style attributes, and skips generated class names (`c2123`, `btn-x9f3k2`, `css-…`).
- `text` – the button's text, used as a fallback when the selector no longer matches.
- `hosts` – a chain of shadow hosts, for banners rendered in an open shadow DOM.
- `generic` – set when the container name looks consent-related. The rule is then also applied on **any** site where that container appears, so teaching one CookieFirst or Eshop-rychle banner covers every site that uses it. You can untick this in the options page.

After a page loads, rules are retried on DOM changes for up to 20 s after the `load` event. Each rule clicks at most once per frame per page load. Teaching a site again replaces its rule for the same banner.

Rules are stored in `chrome.storage.sync`, so they follow your Chrome profile. Hit counts are stored locally.

## Shared rules

Rules are shared between users through a small PHP/MariaDB server (`server/`, running at `cookies.vrana.cz`).

- **Votes.** Every rule you teach is uploaded as your vote. A rule's vote count is the number of different users who taught the same button: same frame host, banner container and selector. Deleting or re-teaching a rule withdraws your vote. For a generic rule, votes from all sites with the same banner and button add up.
- **Applying.** Options → *Apply a shared rule once at least N different users taught it* (default 2). Your own rules always win over shared ones.
- **Privacy.**
  - Users are random 128-bit IDs, stored in `chrome.storage.sync`, so your devices count as one user.
  - An upload contains only the frame host, the container and button selectors, the button text, the generic flag and the ID. The page URL and the top-level site are never sent.
  - Hosts that look private (IP addresses, `localhost`, single-label names, `.local`, `.lan`, `.internal`, …) are never uploaded.
  - The rule list is downloaded as a whole every 6 hours and on "Sync now", so the server never learns which sites you visit.
  - The server stores dates only, never times. It keeps IP addresses only as a keyed hash for one day, for rate limiting.
- **Admin.** `admin.php` lists rules with their votes and voters. From there you can block a single rule, or block a user, which ignores all of their votes.

### Server deployment

1. Point the document root of `cookies.vrana.cz` at `server/public/`. `lib.php` and `config.php` stay one level up, outside the web root.
2. Create the database `vr_cookies` and import `server/schema.sql`.
3. Copy `server/config.sample.php` to `server/config.php` and fill in the DB credentials, `admin_password_hash` (`php -r "echo password_hash('…', PASSWORD_DEFAULT);"`) and a random `ip_secret`.
4. Requires PHP 8.1+ with `pdo_mysql`.

The admin page has no CSRF tokens. Instead, every POST must carry `Sec-Fetch-Site: same-origin`, and the session cookie is `SameSite=Strict`. The web server's own access logs on vrana.cz are outside this code.

## UI

- **Toolbar icon**: start or cancel teaching. **Esc** also cancels. The badge shows `PICK` while teaching, `OK` when a rule is saved, `✓` when something was handled on this page, `off` when the site is disabled, and `×` when the page can't be scripted.
- **Right-click the icon**: forget the rules learned on this site, disable or enable the extension on this site, or open Options.
- **Options page**: view, edit and delete rules, export and import JSON, autoconsent settings (on/off, reject vs. accept, heuristics) and the list of disabled sites.

## Development

```
npm test
```

This builds `dist/` and runs `test/e2e.mjs`. The test starts a local server with fixture sites (`shop.test` embedding `widget.test`, and others), loads the extension in a real browser and checks teaching, replay, generic matching, shadow DOM, cancel and re-teaching.

Branded Chrome ignores `--load-extension`, so the test defaults to **Edge** (`BROWSER=msedge`). Use `BROWSER=chromium` for Playwright's Chromium (`npx playwright install chromium`), or `BROWSER_PATH=…` for any other binary.

The server and sharing tests run only when `CW_DB_USER` is set. They also read `CW_DB_PASS`, `CW_DB_HOST` and `CW_DB_NAME`, where the database name must end in `_test` and defaults to `vr_cookies_test`. The run starts with `php server/test.php`, which recreates the tables. The extension tests then use `php -S` serving `server/public/`. Test browsers resolve `cookies.vrana.cz` to nothing, so they can never reach production.

Files:

- `src/content.js` – runs in every frame: the picker, rule replay, and the autoconsent client.
- `src/background.js` – teaching state, badge, context menu, and the autoconsent backend (rule bundle, main-world eval).
- `src/selector.js` – turns a clicked element into a rule and resolves a rule back to an element.
- `src/rules.js` – storage, host matching, import and export.
- `src/share.js` – random ID, the vote/unvote upload queue, downloading shared rules, and merging them into replay.
- `server/` – the PHP API (`public/api.php`), admin (`public/admin.php`), logic (`lib.php`), schema and CLI test.
- `src/options.*` – the options page.
