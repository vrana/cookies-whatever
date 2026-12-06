// End-to-end test: loads dist/ into Chromium and teaches/replays rules on local fixture sites.
// Hostnames *.test are mapped to 127.0.0.1, so shop.test and widget.test are distinct (cross-origin) sites.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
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
	const delay = Number(new URL(req.url, 'http://x').searchParams.get('delay')) || 0; // a slow script holds up the page's load
	setTimeout(() => res.writeHead(200, { 'content-type': type }).end(readFileSync(file, 'utf8').replaceAll('{{PORT}}', String(port))), delay);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const url = (host, path) => `http://${host}.test:${port}/${path}`;

// ---------- shared-rules server (optional) ----------
// Runs when server/config.php exists or CW_DB_USER is set: server/test.php, then php -S on server/public.
// CW_TEST makes config() use the test database (db_name + '_test') with config.php's credentials, and send no mail.
const dbEnv =
	existsSync(join(root, 'server', 'config.php')) || process.env.CW_DB_USER ? { CW_IP_SECRET: 'test', ...process.env, CW_TEST: '1' } : null;
const ADMIN_PASSWORD = 'test';
let php = null;
let apiUrl = 'http://127.0.0.1:1/api.php'; // unreachable: sharing silently queues
if (dbEnv) {
	console.log('server tests (php server/test.php):');
	const r = spawnSync('php', [join(root, 'server', 'test.php')], { env: dbEnv, encoding: 'utf8' });
	process.stdout.write(r.stdout.replace(/^/gm, '  ') + r.stderr);
	if (r.status !== 0) process.exit(1);
	const phpPort = await freePort();
	php = spawn('php', ['-S', `127.0.0.1:${phpPort}`, '-t', join(root, 'server', 'public')], {
		env: { ...dbEnv, CW_ADMIN_HASH: '$2y$12$Z.5h68IZ8eXyr2o7ntvrwO3mk3Q7eNArMy6Iid5RvURpnUDHOlw4W' }, // password_hash('test')
		stdio: 'ignore',
	});
	apiUrl = `http://127.0.0.1:${phpPort}/api.php`;
	for (let i = 0; i < 50 && !(await fetch(apiUrl + '?action=rules').catch(() => null)); i++) await new Promise((r) => setTimeout(r, 100));
	console.log('\nextension tests:');
} else {
	console.log('No server/config.php or CW_DB_USER: skipping server and sharing tests.\n');
}

function freePort() {
	return new Promise((res) => {
		const s = createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => res(port));
		});
	});
}

// Browser: BROWSER=msedge (default), chrome, chromium (Playwright's own); or BROWSER_PATH=<executable>.
// Branded Chrome/Edge ignore --load-extension unless the DisableLoadExtensionCommandLineSwitch feature is turned off.
// The production server is unresolvable, so tests can never talk to it.
const browser = process.env.BROWSER || 'msedge';
const userDataDirs = [];
async function launch() {
	const userDataDir = mkdtempSync(join(tmpdir(), 'cc-e2e-'));
	userDataDirs.push(userDataDir);
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : browser === 'chromium' ? {} : { channel: browser }),
		headless: !process.env.HEADED,
		ignoreDefaultArgs: ['--disable-extensions'],
		args: [
			`--disable-extensions-except=${dist}`,
			`--load-extension=${dist}`,
			'--disable-features=DisableLoadExtensionCommandLineSwitch',
			'--host-resolver-rules=MAP *.test 127.0.0.1, MAP cookies.vrana.cz ~NOTFOUND',
		],
	});
	const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }).catch(() => {
		console.error(`Extension did not load in ${browser}; this browser probably ignores --load-extension. Try BROWSER=msedge or BROWSER=chromium.`);
		process.exit(2);
	}));
	// Deterministic: only our rules (no autoconsent), local server.
	await sw.evaluate((serverUrl) => chrome.storage.sync.set({ settings: { autoconsent: false, serverUrl } }), apiUrl);
	const page = context.pages()[0] || (await context.newPage());
	return { context, sw, page };
}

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

const { context, sw, page } = await launch();
const swLogs = [];
sw.on?.('console', (m) => swLogs.push(m.text()));

const rules = () => sw.evaluate(async () => Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('r:')).map(([, v]) => v));
const arm = () => sw.evaluate(() => globalThis.ccArm());
const badge = (tabId) => sw.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId);
// What the toolbar icon shows for a tab (chrome.action has no getIcon): { action: 'reject' | 'accept' | '' }.
const done = (tabId) => sw.evaluate(async (tabId) => (await chrome.storage.session.get('done:' + tabId))['done:' + tabId] || null, tabId);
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
async function patchSettings(worker, patch) {
	await worker.evaluate(async (patch) => {
		const { settings } = await chrome.storage.sync.get('settings');
		await chrome.storage.sync.set({ settings: { ...settings, ...patch } });
	}, patch);
}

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
	assert.equal(rule.action, 'reject', 'guessed from the button text');
	assert.doesNotMatch(rule.selector, /x9f3k2|q2w7e5/, 'generated classes must not be used');
	await page.waitForTimeout(300);
	assert.equal(await page.locator('text=Accept or Reject?').count(), 0, 'no question when the action was guessed');
	assert.deepEqual(await done(tabId), { action: 'reject', by: 'own' }, 'the icon shows Reject');
	assert.equal(await badge(tabId), '', 'the icon replaces the badge');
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
	const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
	assert.deepEqual(await waitFor(() => done(tabId), 'icon state after replay'), { action: 'reject', by: 'own' });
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
	assert.equal(rule.action, 'accept', '"OK" is guessed as accept');
	await page.reload();
	await waitFor(() => choice(page.mainFrame()), 'auto-click on plain.test');
	await page.goto(url('plain2', 'plain.html'));
	await page.waitForTimeout(1500);
	assert.equal(await choice(page.mainFrame()), null, 'must not click on plain2.test');
});

await test('a consent-named inner box is the anchor, not an anonymous outer wrapper', async () => {
	await page.goto(url('nested', 'nested.html'));
	await arm();
	await page.click('#paySubs_consentButton');
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'nested.test'), 'nested rule');
	assert.equal(rule.container, '#paySubs_cmp');
	assert.equal(rule.generic, true);
	await page.goto(url('nested2', 'nested.html'));
	await waitFor(() => choice(page.mainFrame()), 'auto-click on nested2.test');
	assert.equal(await choice(page.mainFrame()), 'consent');
});

await test('an unguessable button asks Accept or Reject', async () => {
	await page.goto(url('ask', 'ask.html'));
	await arm();
	await page.click('button.go');
	await page.locator('text=Accept or Reject?').waitFor(); // shadow DOM bar in the top frame
	assert.equal((await rules()).find((r) => r.host === 'ask.test').action, '');
	const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
	assert.equal(await badge(tabId), 'OK', 'no icon until answered');
	await page.locator('button[data-a=accept]').click();
	await waitFor(async () => (await rules()).find((r) => r.host === 'ask.test').action === 'accept', 'action set to accept');
	assert.deepEqual(await done(tabId), { action: 'accept', by: 'own' }, 'the icon shows Accept after answering');
});

await test('two steps: Settings, then Reject all in the settings layer', async () => {
	await page.goto(url('layered', 'layered.html'));
	const tabId = await arm();
	await page.click('button.settings');
	await page.locator('text=Step 2').waitFor(); // still teaching
	assert.equal(await badge(tabId), 'PICK');
	await page.click('button.reject');
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'layered.test'), 'rule saved after the deciding click');
	assert.equal(rule.text, 'Cookie settings');
	assert.equal(rule.action, 'reject');
	assert.deepEqual(rule.next.map((s) => s.text), ['Reject all']);
	assert.equal(await choice(page.mainFrame()), 'reject');
	await waitFor(async () => (await badge(tabId)) !== 'PICK', 'teaching ended');
	await page.reload();
	assert.equal(await waitFor(() => choice(page.mainFrame()), 'both steps replayed'), 'reject');
});

await test('switches are recorded as states and only switched when needed', async () => {
	await page.goto(url('toggles', 'toggles.html'));
	await arm();
	await page.click('button.settings');
	await page.click('text=Analytics'); // the checkbox's label
	await page.click('#marketing'); // an ARIA switch
	await page.click('button.save');
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'toggles.test'), 'rule saved after Save');
	assert.deepEqual(rule.next.map((s) => s.checked), [false, false, undefined]);
	assert.equal(rule.action, 'reject', 'Save after switching everything off');
	assert.equal(await choice(page.mainFrame()), 'save:analytics=false,marketing=false');
	await page.reload();
	assert.equal(await waitFor(() => choice(page.mainFrame()), 'replay'), 'save:analytics=false,marketing=false');
	await page.goto(url('toggles', 'toggles.html?off'));
	assert.equal(await waitFor(() => choice(page.mainFrame()), 'replay with the switches already off'), 'save:analytics=false,marketing=false');
});

await test('a banner shown before its handlers exist is clicked again after load', async () => {
	await page.goto(url('late', 'late.html'));
	await page.waitForLoadState('load');
	await arm();
	await page.click('#settings');
	await page.click('#reject');
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'late.test'), 'rule saved');
	assert.deepEqual(rule.next.map((s) => s.text), ['Reject all']);
	await page.reload({ waitUntil: 'commit' });
	assert.equal(await waitFor(() => choice(page.mainFrame()), 'both steps replayed despite the early first click', 10000), 'reject');
});

await test('Done ends teaching with the steps so far', async () => {
	await page.goto(url('layered2', 'layered.html'));
	await arm();
	await page.click('button.settings');
	await page.click('text=Done');
	const rule = await waitFor(async () => (await rules()).find((r) => r.host === 'layered2.test'), 'rule saved by Done');
	assert.equal(rule.next, undefined);
	assert.equal(rule.action, '');
	await page.locator('text=Accept or Reject?').waitFor();
	await page.locator('button.forget').click(); // a rule that only opens the settings is no use
	await waitFor(async () => !(await rules()).some((r) => r.id === rule.id), 'Forget deletes the rule');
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

const dbAdminFlags = () => page.evaluate(() => ({ ...document.body.dataset }));

await test('Drop in a database admin is never remembered', async () => {
	await page.goto(url('dbadmin', 'adminer.html'));
	const before = (await rules()).length;
	const tabId = await arm();
	await page.click('input[name=drop]');
	await page.locator('text=Not remembered').waitFor();
	await page.click('input.save'); // Save in a form with fields to fill
	await page.waitForTimeout(300);
	assert.equal((await rules()).length, before, 'nothing recorded');
	assert.equal(await badge(tabId), 'PICK', 'still teaching');
	assert.equal((await dbAdminFlags()).dropped, '1', 'the click itself went through');
	await page.keyboard.press('Escape');
});

await test('rules never click Drop; shared rules only click consent buttons', async () => {
	const shared = (selector, text) => ({ key: 'k' + selector, host: 'dbadmin.test', container: null, hosts: [], selector, text, action: 'reject', generic: false, votes: 5, accept: 0, reject: 5 });
	const saved = await sw.evaluate(() => chrome.storage.local.get('shared'));
	await sw.evaluate(
		(rules) => chrome.storage.local.set({ shared: { rules } }),
		[shared('input[name="drop"]', 'Reject all'), shared('input[name="truncate"]', 'Truncate'), shared('button.export', 'Export'), shared('input.save', 'Save'), shared('#cookie-bar button.reject', 'Reject all')],
	);
	try {
		await page.goto(url('dbadmin', 'adminer.html'));
		await waitFor(async () => (await dbAdminFlags()).choice, 'the consent button is clicked');
		await page.waitForTimeout(1500);
		assert.deepEqual(await dbAdminFlags(), { choice: 'reject' }, 'only the consent button');
		assert.ok(swLogs.some((l) => l.includes('refused to replay s:kinput[name="drop"]')), 'logged: ' + swLogs.join('\n'));
		// Own rules (they win over shared ones) may click anything that isn't destructive.
		await sw.evaluate(() =>
			chrome.storage.sync.set({
				'r:dbdrop': { id: 'dbdrop', host: 'dbadmin.test', container: null, hosts: [], selector: 'input[name="drop"]', text: 'Drop', action: 'reject', created: 1 },
				'r:dbexport': { id: 'dbexport', host: 'dbadmin.test', container: null, hosts: [], selector: 'button.export', text: 'Export', action: 'reject', created: 1 },
			}),
		);
		await page.reload();
		await waitFor(async () => (await dbAdminFlags()).exported, 'own rule clicks Export');
		await page.waitForTimeout(1500);
		assert.equal((await dbAdminFlags()).dropped, undefined, 'own rule never clicks Drop');
	} finally {
		await sw.evaluate((saved) => Promise.all([chrome.storage.local.remove('shared'), chrome.storage.sync.remove(['r:dbdrop', 'r:dbexport'])]).then(() => chrome.storage.local.set(saved)), saved);
	}
});

await test('a disabled site clicks nothing', async () => {
	await patchSettings(sw, { disabledSites: ['layered.test'] });
	try {
		await page.goto(url('www.layered', 'layered.html')); // www. and subdomains count as the same site
		await page.waitForTimeout(2500);
		assert.equal(await choice(page.mainFrame()), null);
		await page.goto(url('layered', 'layered.html'));
		await page.waitForTimeout(2500);
		assert.equal(await choice(page.mainFrame()), null);
	} finally {
		await patchSettings(sw, { disabledSites: [] });
	}
	await page.reload();
	assert.equal(await waitFor(() => choice(page.mainFrame()), 'clicks again once enabled'), 'reject');
});

/** Load the widget, let its rule click, then show the banner again and teach the button `which`. */
async function teachWidgetAgain(which) {
	await page.goto(url('widget', 'widget.html'));
	await waitFor(() => choice(page.mainFrame()), 'auto-click');
	await page.evaluate(() => {
		delete document.body.dataset.choice;
	});
	await page.addScriptTag({ url: 'banner.js' });
	await page.locator('#cookie-consent').waitFor();
	await arm();
	await page.locator(`[data-choice=${which}]`).click();
}

async function widgetChoice(settings) {
	await patchSettings(sw, settings);
	await page.goto(url('widget', 'widget.html'));
	return waitFor(() => choice(page.mainFrame()), 'auto-click');
}

await test('Accept and Reject of one banner are both kept; the preference picks', async () => {
	const widgetRules = async () => (await rules()).filter((r) => r.host === 'widget.test');
	await teachWidgetAgain('accept'); // the existing rule rejects
	await waitFor(async () => (await widgetRules()).length === 2, 'Accept rule added next to Reject');
	assert.deepEqual((await widgetRules()).map((r) => r.action).sort(), ['accept', 'reject']);
	try {
		assert.equal(await widgetChoice({ choice: 'reject' }), 'reject');
		assert.equal(await widgetChoice({ choice: 'accept' }), 'accept');
		assert.equal(await widgetChoice({ choice: 'any' }), 'reject', 'Reject or Accept');
		assert.equal(await widgetChoice({ choice: 'accept-any' }), 'accept', 'Accept or Reject');
	} finally {
		await patchSettings(sw, { choice: 'reject' });
	}
	// Teaching the same action again replaces only that rule.
	const before = (await widgetRules()).find((r) => r.action === 'accept');
	await teachWidgetAgain('accept');
	await waitFor(async () => (await widgetRules()).some((r) => r.action === 'accept' && r.id !== before.id), 'Accept rule replaced');
	assert.deepEqual((await widgetRules()).map((r) => r.action).sort(), ['accept', 'reject']);
	// Leave only Accept for the sharing tests below.
	await sw.evaluate((id) => chrome.storage.sync.remove('r:' + id), (await widgetRules()).find((r) => r.action === 'reject').id);
});

await test('autoconsent fallback initializes without errors', async () => {
	await patchSettings(sw, { autoconsent: true });
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto(url('nocmp', 'plain.html'));
	await page.waitForTimeout(1500);
	assert.deepEqual(errors, []);
	assert.ok(!swLogs.some((l) => /error/i.test(l)), swLogs.join('\n'));
	await patchSettings(sw, { autoconsent: false });
});

await test('a click by autoconsent is reported as a prefilled GitHub issue', async () => {
	const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: '*://nocmp.test/*' }))[0].id);
	await sw.evaluate((id) => chrome.storage.session.set({ ['done:' + id]: { action: 'reject', by: 'autoconsent', cmp: 'didomi', cosmetic: false } }), tabId);
	// Capture the new tab instead of opening GitHub.
	const created = await sw.evaluate(async (id) => {
		const create = chrome.tabs.create;
		let props;
		chrome.tabs.create = async (p) => (props = p);
		try {
			await globalThis.ccMenu('reportDdg', id);
		} finally {
			chrome.tabs.create = create;
		}
		return props;
	}, tabId);
	const u = new URL(created.url);
	assert.equal(u.origin + u.pathname, 'https://github.com/duckduckgo/autoconsent/issues/new');
	assert.equal(u.searchParams.get('title'), 'nocmp.test: wrong action by didomi');
	assert.doesNotMatch(u.searchParams.get('body'), /plain\.html/, 'only the host, not the page address');
});

await test('options page renders rules with their action and saves the preference', async () => {
	const errors = [];
	const opts = await context.newPage();
	opts.on('pageerror', (e) => errors.push(e.message));
	await opts.goto(new URL('options.html', sw.url()).href);
	await opts.locator('#rules tr').first().waitFor();
	assert.equal(await opts.locator('#rules select').count(), (await rules()).length, 'an action select per rule');
	assert.equal(await opts.locator('#rules .step', { hasText: '→ Reject all' }).count(), 2, 'the further steps of the layered and late rules');
	assert.equal(await opts.locator('#rules .step', { hasText: '→ Analytics (off)' }).count(), 1, 'a checkbox named by its label, with its state');
	assert.equal(await opts.locator('#choice').inputValue(), 'reject');
	await opts.selectOption('#choice', 'any');
	await waitFor(async () => (await sw.evaluate(async () => (await chrome.storage.sync.get('settings')).settings.choice)) === 'any', 'choice saved');
	await patchSettings(sw, { choice: 'reject' });
	await opts.close();
	assert.deepEqual(errors, []);
});

// ---------- sharing (needs the PHP server) ----------

async function sharedRules() {
	return (await (await fetch(apiUrl + '?action=rules', { cache: 'no-store' })).json()).rules;
}
async function post(action, body) {
	const res = await fetch(`${apiUrl}?action=${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
	const text = await res.text();
	assert.equal(res.status, 200, text);
	return JSON.parse(text);
}
const adminUrl = () => apiUrl.replace('api.php', 'admin.php');
async function adminPost(cookie, fields, site = 'same-origin') {
	return fetch(adminUrl(), {
		method: 'POST',
		redirect: 'manual',
		headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, ...(site ? { 'sec-fetch-site': site } : {}) },
		body: new URLSearchParams(fields),
	});
}

if (php) {
	let ownRule;
	let other;

	await test('taught rules are uploaded as votes; replaced and deleted rules are withdrawn', async () => {
		ownRule = await waitFor(async () => (await rules()).find((r) => r.host === 'widget.test' && r.shared), 'rule marked shared', 10000);
		const shared = await sharedRules();
		const widget = shared.filter((r) => r.host === 'widget.test');
		assert.equal(widget.length, 1, 'the deleted "Reject all" rule was unvoted: ' + JSON.stringify(widget));
		assert.equal(widget[0].text, 'Accept all');
		assert.equal(widget[0].votes, 1);
		assert.equal(widget[0].action, 'accept');
		assert.ok(shared.some((r) => r.host === 'shadow.test'), 'shadow rule uploaded');
		const layered = shared.find((r) => r.host === 'layered.test');
		assert.deepEqual(layered?.next?.map((s) => s.text), ['Reject all'], 'multi-step rule uploaded with its steps');
		assert.deepEqual(shared.find((r) => r.host === 'toggles.test')?.next?.map((s) => s.checked), [false, false, null]);
		assert.equal(await sw.evaluate(async () => (await chrome.storage.local.get('pending')).pending?.length || 0), 0, 'queue empty');
	});

	await test('a shared rule applies once it has enough votes', async () => {
		const { host, container, hosts, selector, text, generic, action } = ownRule;
		for (const user of ['b'.repeat(32), 'c'.repeat(32)]) await post('vote', { user, rule: { host, container, hosts, selector, text, generic, action } });
		other = await launch();
		await patchSettings(other.sw, { minVotes: 3 }); // choice defaults to reject
		await other.sw.evaluate(() => globalThis.ccSync());
		await other.page.goto(url('shop', 'shop.html'));
		let frame = await waitFor(() => other.page.frame({ url: /widget\.html/ }), 'iframe');
		await other.page.waitForTimeout(2000);
		assert.equal(await choice(frame), null, 'an accept rule is not applied when the user prefers reject');
		await patchSettings(other.sw, { choice: 'any' });
		await other.page.reload();
		frame = await waitFor(() => other.page.frame({ url: /widget\.html/ }), 'iframe');
		await waitFor(() => choice(frame), 'auto-click by shared rule');
		assert.equal(await choice(frame), 'accept');
		const stats = await other.sw.evaluate(async () => (await chrome.storage.local.get('stats')).stats);
		assert.ok(Object.keys(stats).some((k) => k.startsWith('s:')), 'hit recorded under s:<key>');
	});

	await test('reporting a shared rule stops it here; enough reports hide it until the admin dismisses them', async () => {
		const tabId = await other.sw.evaluate(async () => (await chrome.tabs.query({ url: '*://shop.test/*' }))[0].id);
		const key = (await sharedRules()).find((r) => r.host === 'widget.test').key;
		assert.equal((await other.sw.evaluate(async (id) => (await chrome.storage.session.get('done:' + id))['done:' + id], tabId))?.shared, key, 'the clicking shared rule is remembered');
		await other.sw.evaluate((id) => globalThis.ccMenu('report:accepted', id), tabId);
		await waitFor(async () => (await other.sw.evaluate(async () => (await chrome.storage.local.get('pending')).pending?.length || 0)) === 0, 'report sent', 10000);
		await other.page.reload();
		await other.page.waitForTimeout(2000);
		assert.equal(await choice(other.page.frame({ url: /widget\.html/ })), null, 'reported rule not applied for the reporter');
		assert.ok((await sharedRules()).some((r) => r.key === key), 'one report does not hide it for others');
		for (const user of ['d'.repeat(32), 'e'.repeat(32)]) await post('report', { user, key, reason: 'wrong' });
		assert.equal((await sharedRules()).some((r) => r.key === key), false, 'hidden after 3 reports');
		const cookie = (await adminPost('', { password: ADMIN_PASSWORD })).headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
		const html = await (await fetch(adminUrl() + '?reported=1', { headers: { cookie } })).text();
		const id = html.match(/name="action" value="dismiss_reports"><input type="hidden" name="id" value="(\d+)"/)?.[1];
		assert.ok(id, 'reported rule listed in admin');
		assert.equal((await adminPost(cookie, { action: 'dismiss_reports', id })).status, 303);
		assert.ok((await sharedRules()).some((r) => r.key === key), 'back after dismissing');
		await other.sw.evaluate(() => chrome.storage.sync.remove('reported')); // "Use again", for the following tests
	});

	await test('not applied below the threshold', async () => {
		await patchSettings(other.sw, { minVotes: 4 });
		await other.page.reload();
		await other.page.waitForTimeout(2000);
		assert.equal(await choice(other.page.frame({ url: /widget\.html/ })), null);
	});

	await test('rules from before Accept/Reject existed are classified and uploaded on sync', async () => {
		// As stored by the previous version: no action, never uploaded.
		const legacy = { id: 'legacy1', host: 'legacy.test', topHost: 'legacy.test', container: '#cookie-consent', hosts: [], selector: 'button.deny', text: 'Reject all', generic: false, created: Date.now() };
		await other.sw.evaluate((r) => chrome.storage.sync.set({ ['r:' + r.id]: r }), legacy);
		await other.sw.evaluate(() => globalThis.ccSync());
		const r = await waitFor(async () => (await other.sw.evaluate(async () => (await chrome.storage.sync.get('r:legacy1'))['r:legacy1']))?.shared && true, 'legacy rule shared', 10000);
		assert.ok(r);
		const stored = await other.sw.evaluate(async () => (await chrome.storage.sync.get('r:legacy1'))['r:legacy1']);
		assert.equal(stored.action, 'reject');
		const shared = (await sharedRules()).find((x) => x.host === 'legacy.test');
		assert.equal(shared?.action, 'reject');
	});

	await test('deleting an own rule withdraws the vote', async () => {
		await sw.evaluate((id) => chrome.storage.sync.remove('r:' + id), ownRule.id);
		await waitFor(async () => (await sharedRules()).find((r) => r.host === 'widget.test')?.votes === 2, 'votes to drop to 2', 10000);
	});

	await test('admin: cross-site POST refused, login, block rule and user', async () => {
		assert.equal((await adminPost('', { password: ADMIN_PASSWORD }, 'cross-site')).status, 403, 'cross-site');
		assert.equal((await adminPost('', { password: ADMIN_PASSWORD }, null)).status, 403, 'no Sec-Fetch-Site');
		const login = await adminPost('', { password: ADMIN_PASSWORD });
		assert.equal(login.status, 303);
		const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
		const html = await (await fetch(adminUrl() + '?host=widget.test', { headers: { cookie } })).text();
		const id = html.match(/name="action" value="block_rule"><input type="hidden" name="id" value="(\d+)"/)?.[1];
		assert.ok(id, 'rule listed in admin');
		assert.equal((await adminPost(cookie, { action: 'block_rule', id })).status, 303);
		assert.equal((await sharedRules()).some((r) => r.host === 'widget.test'), false, 'blocked rule not exported');
		// Applied rule disappears for other users after sync.
		await patchSettings(other.sw, { minVotes: 1 });
		await other.sw.evaluate(() => globalThis.ccSync());
		await other.page.reload();
		await other.page.waitForTimeout(2000);
		assert.equal(await choice(other.page.frame({ url: /widget\.html/ })), null, 'blocked rule not applied');
		// Blocking a user hides all their votes.
		const user = await sw.evaluate(async () => (await chrome.storage.sync.get('userId')).userId);
		assert.ok((await sharedRules()).some((r) => r.host === 'shadow.test'));
		assert.equal((await adminPost(cookie, { action: 'block_user', id: user })).status, 303);
		assert.equal((await sharedRules()).some((r) => r.host === 'shadow.test'), false, 'blocked user votes ignored');
	});

	await other?.context.close();
}

await context.close();
server.close();
php?.kill();
for (const dir of userDataDirs) rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
