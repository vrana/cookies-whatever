// Firefox smoke test: installs dist-firefox/ temporarily over WebDriver BiDi (built into Firefox; no extra packages)
// and checks teaching inside a cross-origin iframe, replay, generic rules and that nothing is uploaded without
// Firefox's data consent. FIREFOX_PATH=<firefox.exe> overrides the default location, HEADED=1 shows the window.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist-firefox');
const fixtures = join(root, 'test', 'fixtures');
const firefox = process.env.FIREFOX_PATH || 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
if (!existsSync(firefox)) {
	console.log(`Firefox not found at ${firefox}: skipping Firefox tests (set FIREFOX_PATH).`);
	process.exit(0);
}

const server = createServer((req, res) => {
	const file = join(fixtures, new URL(req.url, 'http://x').pathname);
	if (!file.startsWith(fixtures) || !existsSync(file)) return res.writeHead(404).end();
	const type = file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8';
	res.writeHead(200, { 'content-type': type }).end(readFileSync(file, 'utf8').replaceAll('{{PORT}}', String(port)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const url = (host, path) => `http://${host}.test:${port}/${path}`;

// ---------- Firefox with a fixed extension UUID, *.test resolving to this machine ----------

const EXT_ID = 'cookies-whatever@vrana.cz';
const UUID = '6b3f0c55-8a64-4d0c-9a3e-2f1d7c0e9b11';
const profile = mkdtempSync(join(tmpdir(), 'cc-ff-'));
const prefs = {
	'extensions.webextensions.uuids': JSON.stringify({ [EXT_ID]: UUID }),
	'network.dns.localDomains': ['shop', 'widget', 'other', 'plain'].map((h) => h + '.test').join(','),
	'dom.security.https_first': false,
	'browser.shell.checkDefaultBrowser': false,
	'browser.startup.homepage_override.mstone': 'ignore',
	'datareporting.policy.dataSubmissionEnabled': false,
	'app.update.disabledForTesting': true,
};
writeFileSync(join(profile, 'user.js'), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));

const ff = spawn(firefox, [...(process.env.HEADED ? [] : ['--headless']), '--no-remote', '--profile', profile, '--remote-debugging-port', '0'], {
	stdio: ['ignore', 'ignore', 'pipe'],
	env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' }, // lets BiDi evaluate in extension pages (this test profile only)
});
const wsUrl = await new Promise((res, rej) => {
	let err = '';
	const timer = setTimeout(() => rej(new Error('Firefox did not start WebDriver BiDi:\n' + err)), 30000);
	ff.stderr.on('data', (d) => {
		err += d;
		const m = err.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
		if (m) {
			clearTimeout(timer);
			res(m[1]);
		}
	});
});

// ---------- minimal BiDi client ----------

const ws = new WebSocket(wsUrl.replace(/\/?$/, '/session'));
await new Promise((res, rej) => ws.addEventListener('open', res, { once: true }) || ws.addEventListener('error', rej, { once: true }));
let nextId = 1;
const pending = new Map();
ws.addEventListener('message', ({ data }) => {
	const msg = JSON.parse(data);
	if (!pending.has(msg.id)) return;
	const { res, rej, method } = pending.get(msg.id);
	pending.delete(msg.id);
	if (msg.type === 'error') rej(new Error(`${method}: ${msg.error}: ${msg.message}`));
	else res(msg.result);
});
function bidi(method, params = {}) {
	const id = nextId++;
	ws.send(JSON.stringify({ id, method, params }));
	return new Promise((res, rej) => pending.set(id, { res, rej, method }));
}

/** Evaluate an async function body in a context; the value goes through JSON. */
async function run(context, body) {
	const r = await bidi('script.evaluate', {
		expression: `(async () => JSON.stringify(await (async () => { ${body} })() ?? null))()`,
		target: { context },
		awaitPromise: true,
	});
	if (r.type === 'exception') throw new Error(`in page: ${r.exceptionDetails.text}`);
	return JSON.parse(r.result.value);
}

async function waitFor(fn, what, timeout = 8000) {
	const end = Date.now() + timeout;
	for (;;) {
		const v = await fn().catch(() => null);
		if (v) return v;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 150));
	}
}

async function frameContext(top, urlPart) {
	const { contexts } = await bidi('browsingContext.getTree', { root: top });
	const find = (c) => (c.url.includes(urlPart) ? c : c.children?.map(find).find(Boolean));
	return find(contexts[0])?.context;
}

/**
 * A real (trusted) mouse click on a selector in a browsing context. For an iframe, pass the iframe's own context:
 * actions on the top context at iframe coordinates reach the <iframe> element, not the framed document.
 */
async function click(context, selector) {
	const [x, y] = await run(context, `const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];`);
	await bidi('input.performActions', {
		context,
		actions: [{ type: 'pointer', id: 'mouse', actions: [
			{ type: 'pointerMove', x: Math.round(x), y: Math.round(y) },
			{ type: 'pointerDown', button: 0 },
			{ type: 'pointerUp', button: 0 },
		] }],
	});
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

try {
	await bidi('session.new', { capabilities: {} });
	const { extension } = await bidi('webExtension.install', { extensionData: { type: 'path', path: dist } });
	assert.equal(extension, EXT_ID);
	// After install the extension opens its options page (BiDi may not navigate to moz-extension: itself).
	// From that page the test reaches storage and the background page.
	const tabs = async () => (await bidi('browsingContext.getTree', { maxDepth: 0 })).contexts;
	const ext = await waitFor(async () => (await tabs()).find((c) => c.url.startsWith(`moz-extension://${UUID}/options.html`))?.context, 'options page opened on install');
	const page = (await tabs()).find((c) => c.context !== ext).context;
	await waitFor(() => run(ext, `return document.readyState === 'complete' && !!browser.storage;`), 'options page loaded');
	await run(ext, `await browser.storage.sync.set({ settings: { autoconsent: false, serverUrl: 'http://127.0.0.1:1/api.php' } });`);
	const rules = () => run(ext, `return Object.entries(await browser.storage.sync.get(null)).filter(([k]) => k.startsWith('r:')).map(([, v]) => v);`);
	const arm = (host) => run(ext, `const [t] = await browser.tabs.query({ url: '*://${host}/*' }); const bg = await browser.runtime.getBackgroundPage(); return bg.ccArm(t.id);`);
	const choice = (context) => run(context, `return document.body.dataset.choice || null;`);
	const go = (u) => bidi('browsingContext.navigate', { context: page, url: u, wait: 'complete' });

	await test('teach a button inside a cross-origin iframe', async () => {
		await go(url('shop', 'shop.html'));
		const widget = await waitFor(() => frameContext(page, 'widget.html'), 'iframe');
		await waitFor(() => run(widget, `return !!document.querySelector('#cookie-consent');`), 'banner');
		await arm('shop.test');
		await waitFor(() => run(page, `return document.documentElement.innerText.includes('Click the cookie-banner button');`), 'hint label');
		await click(widget, '[data-choice=reject]');
		const [rule] = await waitFor(async () => ((await rules()).length ? rules() : null), 'rule to be saved');
		assert.equal(rule.host, 'widget.test');
		assert.equal(rule.container, '#cookie-consent');
		assert.equal(rule.action, 'reject');
		assert.equal(rule.generic, true);
		assert.equal(await choice(widget), 'reject', 'the click went through to the page');
	});

	await test('replay on reload (iframe)', async () => {
		await go(url('shop', 'shop.html'));
		const widget = await waitFor(() => frameContext(page, 'widget.html'), 'iframe');
		assert.equal(await waitFor(() => choice(widget), 'auto-click in iframe'), 'reject');
	});

	await test('generic rule applies on a different site with the same banner', async () => {
		await go(url('other', 'other.html'));
		assert.equal(await waitFor(() => choice(page), 'auto-click on other.test'), 'reject');
	});

	await test('nothing is uploaded without Firefox data consent', async () => {
		const perms = await run(ext, `return browser.permissions.getAll();`);
		assert.deepEqual(perms.data_collection, [], 'consent starts not granted');
		await run(ext, `const bg = await browser.runtime.getBackgroundPage(); await bg.ccSync();`);
		const [rule] = await rules();
		assert.ok(!rule.shared, 'not uploaded');
		assert.equal(await run(ext, `return ((await browser.storage.local.get('pending')).pending || []).length;`), 0, 'nothing queued');
		await bidi('browsingContext.reload', { context: ext, wait: 'complete' });
		await waitFor(() => run(ext, `return !document.getElementById('consentHint').hidden;`), 'consent hint in options');
		assert.equal(await run(ext, `return document.getElementById('share').checked;`), false, 'Share unticked until consent');
	});
} finally {
	ws.close();
	ff.kill();
	server.close();
	await new Promise((r) => setTimeout(r, 500));
	rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures ? `\n${failures} Firefox test(s) failed` : '\nAll Firefox tests passed');
process.exit(failures ? 1 : 0);
