// End-to-end test: loads dist/ into Chromium and teaches/replays rules on local fixture sites.
// Hostnames *.test are mapped to 127.0.0.1, so shop.test and widget.test are distinct (cross-origin) sites.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const fixtures = join(root, 'test', 'fixtures');

const server = createServer((req, res) => {
	const file = join(fixtures, new URL(req.url, 'http://x').pathname);
	if (!file.startsWith(fixtures) || !existsSync(file)) return res.writeHead(404).end();
	const type = file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8';
	res.writeHead(200, { 'content-type': type }).end(readFileSync(file, 'utf8').replaceAll('{{PORT}}', String(port)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const url = (host, path) => `http://${host}.test:${port}/${path}`;

// Browser: BROWSER=msedge (default), chrome, chromium (Playwright's own); or BROWSER_PATH=<executable>.
// Branded Chrome/Edge ignore --load-extension unless the DisableLoadExtensionCommandLineSwitch feature is turned off.
const browser = process.env.BROWSER || 'msedge';
const userDataDir = mkdtempSync(join(tmpdir(), 'cc-e2e-'));
const context = await chromium.launchPersistentContext(userDataDir, {
	...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : browser === 'chromium' ? {} : { channel: browser }),
	headless: !process.env.HEADED,
	ignoreDefaultArgs: ['--disable-extensions'],
	args: [
		`--disable-extensions-except=${dist}`,
		`--load-extension=${dist}`,
		'--disable-features=DisableLoadExtensionCommandLineSwitch',
		'--host-resolver-rules=MAP *.test 127.0.0.1',
	],
});

let failures = 0;
async function test(name, fn) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		failures++;
		console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
	}
}

const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }).catch(() => {
	console.error(`Extension did not load in ${browser}; this browser probably ignores --load-extension. Try BROWSER=msedge or BROWSER=chromium.`);
	process.exit(2);
}));
const swLogs = [];
sw.on?.('console', (m) => swLogs.push(m.text()));
const page = context.pages()[0] || (await context.newPage());

const rules = () => sw.evaluate(async () => Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('r:')).map(([, v]) => v));
const arm = () => sw.evaluate(() => globalThis.ccArm());
const badge = (tabId) => sw.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId);
async function waitFor(fn, what, timeout = 5000) {
	const end = Date.now() + timeout;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}
const choice = (frame) => frame.locator('body').getAttribute('data-choice');

// Deterministic: only our rules, no autoconsent.
await sw.evaluate(() => chrome.storage.sync.set({ settings: { autoconsent: false } }));

await test('teach a button inside a cross-origin iframe', async () => {
	await page.goto(url('shop', 'shop.html'));
	const widget = page.frameLocator('#widget');
	await widget.locator('#cookie-consent').waitFor();
	const tabId = await arm();
	assert.equal(await badge(tabId), 'PICK');
	await page.waitForSelector('text=Click the cookie-banner button'); // hint label in the top frame
	await widget.locator('[data-choice=reject]').click();
	const [rule] = await waitFor(async () => ((await rules()).length ? rules() : null), 'rule to be saved');
	assert.equal(rule.host, 'widget.test');
	assert.equal(rule.topHost, 'shop.test');
	assert.equal(rule.container, '#cookie-consent');
	assert.equal(rule.text, 'Reject all');
	assert.equal(rule.generic, true);
	assert.doesNotMatch(rule.selector, /x9f3k2|q2w7e5/, 'generated classes must not be used');
	// The click itself went through to the page.
	assert.equal(await choice(page.frame({ url: /widget\.html/ })), 'reject');
	assert.equal(await page.locator('text=Click the cookie-banner button').count(), 0, 'hint removed');
	console.log('     rule:', JSON.stringify({ container: rule.container, selector: rule.selector }));
});

await test('replay on reload (iframe)', async () => {
	await page.reload();
	const frame = await waitFor(() => page.frame({ url: /widget\.html/ }), 'iframe');
	await waitFor(() => choice(frame), 'auto-click in iframe');
	assert.equal(await choice(frame), 'reject');
});

await test('same widget embedded in another page also works (rule keyed by frame host)', async () => {
	await page.goto(url('widget', 'widget.html'));
	await waitFor(() => choice(page.mainFrame()), 'auto-click');
	assert.equal(await choice(page.mainFrame()), 'reject');
});

await test('generic rule applies on a different site with the same banner', async () => {
	await page.goto(url('other', 'other.html'));
	await waitFor(() => choice(page.mainFrame()), 'auto-click on other.test');
	assert.equal(await choice(page.mainFrame()), 'reject');
});

await test('teach a non-generic banner; it does not leak to other sites', async () => {
	await page.goto(url('plain', 'plain.html'));
	await arm();
	await page.click('button.ok');
	await waitFor(async () => (await rules()).some((r) => r.host === 'plain.test'), 'plain rule');
	const rule = (await rules()).find((r) => r.host === 'plain.test');
	assert.equal(rule.generic, false);
	await page.reload();
	await waitFor(() => choice(page.mainFrame()), 'auto-click on plain.test');
	await page.goto(url('plain2', 'plain.html'));
	await page.waitForTimeout(1500);
	assert.equal(await choice(page.mainFrame()), null, 'must not click on plain2.test');
});

await test('shadow DOM banner', async () => {
	await page.goto(url('shadow', 'shadow.html'));
	await page.locator('[data-testid=uc-deny-all-button]').waitFor();
	await arm();
	await page.locator('[data-testid=uc-deny-all-button]').click();
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'shadow.test'), 'shadow rule');
	assert.deepEqual(rule.hosts, ['#usercentrics-root']);
	assert.equal(rule.generic, true);
	await page.reload();
	await waitFor(() => choice(page.mainFrame()), 'auto-click in shadow root');
	assert.equal(await choice(page.mainFrame()), 'uc-deny-all-button');
});

await test('Escape cancels picking', async () => {
	await page.goto(url('esc', 'plain.html')); // no rule applies here (plain.test's rule is not generic)
	const before = (await rules()).length;
	const tabId = await arm();
	await page.keyboard.press('Escape');
	await waitFor(async () => (await badge(tabId)) !== 'PICK', 'badge cleared');
	await page.click('button.ok');
	await page.waitForTimeout(300);
	assert.equal((await rules()).length, before);
});

await test('re-teaching a site replaces its rule', async () => {
	await page.goto(url('widget', 'widget.html'));
	await waitFor(() => choice(page.mainFrame()), 'auto-click'); // existing rule clicks reject
	await page.evaluate(() => {
		delete document.body.dataset.choice;
	});
	// Show the banner again and teach "accept" instead.
	await page.addScriptTag({ url: 'banner.js' });
	await page.locator('#cookie-consent').waitFor();
	await arm();
	await page.locator('[data-choice=accept]').click();
	await waitFor(async () => (await rules()).some((r) => r.host === 'widget.test' && r.text === 'Accept all'), 'new rule');
	assert.equal((await rules()).filter((r) => r.host === 'widget.test').length, 1);
});

await test('autoconsent fallback initializes without errors', async () => {
	await sw.evaluate(() => chrome.storage.sync.set({ settings: { autoconsent: true } }));
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto(url('nocmp', 'plain.html'));
	await page.waitForTimeout(1500);
	assert.deepEqual(errors, []);
	assert.ok(!swLogs.some((l) => /error/i.test(l)), swLogs.join('\n'));
});

await context.close();
server.close();
rmSync(userDataDir, { recursive: true, force: true });
console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
