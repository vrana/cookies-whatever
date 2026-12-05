# Cookie Clicker (teach by click)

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

Files:

- `src/content.js` – runs in every frame: the picker, rule replay, and the autoconsent client.
- `src/background.js` – teaching state, badge, context menu, and the autoconsent backend (rule bundle, main-world eval).
- `src/selector.js` – turns a clicked element into a rule and resolves a rule back to an element.
- `src/rules.js` – storage, host matching, import and export.
- `src/options.*` – the options page.
