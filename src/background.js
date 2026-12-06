import { evalSnippets, filterCompactRules } from '@duckduckgo/autoconsent';
import { getRules, getSettings, hostMatches, newId, normHost, pickOwn, preferredAction, recordHit, replacedBy, saveRule, setSettings, deleteRules } from './rules.js';
import { applicableShared, flush, getReported, getShared, getUserId, newUserId, onStorageChanged, queueUnshared, REPORT_REASONS, reportShared, syncShared, unreport } from './share.js';
import { actionOfSteps, guessAction } from './action.js';
import { autoconsentIssueUrl } from './issue.js';

// ---------- badge ----------

const BADGE = {
	pick: { text: 'PICK', color: '#d97706' },
	saved: { text: 'OK', color: '#16a34a' },
	done: { text: '✓', color: '#16a34a' },
	fail: { text: '×', color: '#dc2626' },
	off: { text: 'off', color: '#6b7280' },
};

async function setBadge(tabId, kind) {
	const b = BADGE[kind] || { text: '', color: '#000' };
	try {
		await chrome.action.setBadgeText({ tabId, text: b.text });
		await chrome.action.setBadgeBackgroundColor({ tabId, color: b.color });
	} catch {
		// tab closed
	}
}

async function flashBadge(tabId, kind) {
	await setBadge(tabId, kind);
	setTimeout(() => refreshBadge(tabId), 2500);
}

const ICONS = { 16: 'icons/16.png', 32: 'icons/32.png' };
const ACTION_ICONS = Object.fromEntries(['accept', 'reject'].map((a) => [a, { 16: `icons/${a}-16.png`, 32: `icons/${a}-32.png` }]));

/** The toolbar icon says what was clicked on this page: a red ✗ for Reject, a green ✓ for Accept. */
async function setIcon(tabId, action) {
	await chrome.action.setIcon({ tabId, path: ACTION_ICONS[action] || ICONS }).catch(() => {}); // tab closed
}

async function refreshBadge(tabId) {
	const done = (await chrome.storage.session.get('done:' + tabId))['done:' + tabId];
	const tab = await chrome.tabs.get(tabId).catch(() => null);
	if (!tab) return;
	const settings = await getSettings();
	// Checked last, right before writing: teaching may have started while this was reading (e.g. just after a navigation).
	if (await isArmed(tabId)) {
		await setIcon(tabId, null);
		return setBadge(tabId, 'pick');
	}
	const disabled = isDisabled(settings, tab.url);
	const action = !disabled && ACTION_ICONS[done?.action] ? done.action : null;
	await setIcon(tabId, action);
	if (await isArmed(tabId)) return setBadge(tabId, 'pick'); // armed while the icon was being set
	if (tab.active) refreshMenu(tab, done);
	// The icon shows a known action; the ✓ badge covers clicks whose action is unknown.
	return setBadge(tabId, disabled ? 'off' : action ? '' : done ? 'done' : '');
}

/**
 * The two report menu items for the page's last click: `report` (a shared rule, to our server) and `reportDdg`
 * (the autoconsent fallback, a GitHub issue). `ddg` says whether autoconsent ran on the page at all.
 */
function reportMenuItems(done, ddg) {
	const hidden = { visible: false };
	if (done?.shared) return { report: { visible: true, enabled: true, title: 'Report a wrong click by a shared rule' }, reportDdg: hidden };
	if (done?.by === 'own') return { report: { visible: true, enabled: false, title: 'Clicked by your own rule: use Forget to change it' }, reportDdg: hidden };
	if (done?.by === 'autoconsent') return { report: hidden, reportDdg: { visible: true, title: 'Report a wrong click by DuckDuckGo autoconsent…' } };
	if (ddg) return { report: hidden, reportDdg: { visible: true, title: 'Report a cookie popup DuckDuckGo autoconsent missed…' } };
	return { report: { visible: true, enabled: false, title: 'No shared rule clicked on this page' }, reportDdg: hidden };
}

/** The menu is global, so it follows the active tab. */
async function refreshMenu(tab, done) {
	done ??= (await chrome.storage.session.get('done:' + tab.id))['done:' + tab.id];
	const settings = await getSettings();
	const ddg = settings.autoconsent && !!hostOf(tab.url) && /^https?:/.test(tab.url) && !isDisabled(settings, tab.url);
	for (const [id, props] of Object.entries(reportMenuItems(done, ddg))) {
		chrome.contextMenus.update(id, props, () => void chrome.runtime.lastError);
	}
}

async function refreshActiveMenu() {
	const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
	if (tab) await refreshMenu(tab);
}

chrome.tabs.onActivated.addListener(() => refreshActiveMenu().catch(() => {}));
chrome.windows?.onFocusChanged.addListener(() => refreshActiveMenu().catch(() => {}));

// ---------- state ----------

function hostOf(url) {
	try {
		return normHost(new URL(url).hostname);
	} catch {
		return '';
	}
}

function isDisabled(settings, tabUrl) {
	const host = hostOf(tabUrl);
	return !!host && settings.disabledSites.some((s) => hostMatches(s, host));
}

async function isArmed(tabId) {
	const key = 'armed:' + tabId;
	return !!(await chrome.storage.session.get(key))[key];
}

async function broadcast(tabId, msg) {
	return chrome.tabs.sendMessage(tabId, msg);
}

/** Reply to one frame. It may be gone by now (navigated, iframe removed), which is not an error. */
function sendToFrame(tabId, frameId, msg) {
	chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => {});
}

/**
 * Reply to the document that sent a message. Where the browser reports documentId (Chrome, not Firefox), a reply
 * can't reach a page that has replaced the sender in the same frame by now; that page never asked and only warns.
 */
function replyTo(sender, msg) {
	const target = sender.documentId ? { documentId: sender.documentId } : { frameId: sender.frameId };
	chrome.tabs.sendMessage(sender.tab.id, msg, target).catch(() => {});
}

async function arm(tabId) {
	await chrome.storage.session.remove('rec:' + tabId);
	await chrome.storage.session.set({ ['armed:' + tabId]: true });
	try {
		await broadcast(tabId, { type: 'cc:arm', steps: 0 });
	} catch {
		// No content script yet (tab opened before install/update): inject it and retry.
		try {
			await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
			await broadcast(tabId, { type: 'cc:arm', steps: 0 });
		} catch {
			await chrome.storage.session.remove('armed:' + tabId);
			return flashBadge(tabId, 'fail'); // chrome://, Web Store, ...
		}
	}
	await setBadge(tabId, 'pick');
}

async function disarm(tabId) {
	await chrome.storage.session.remove(['armed:' + tabId, 'rec:' + tabId]);
	await broadcast(tabId, { type: 'cc:disarm' }).catch(() => {});
	await refreshBadge(tabId);
}

// ---------- recording the steps of a rule ----------
// Each click while teaching arrives as a cc:step from the frame where it happened. They are collected per tab in
// `rec:<tabId>` ({ host, topHost, steps, kinds }) and saved as one rule when teaching ends.

const MAX_STEPS = 6; // the first click and up to five more; the server accepts the same
const STEP_FIELDS = ['container', 'hosts', 'selector', 'text'];

async function getRec(tabId) {
	return (await chrome.storage.session.get('rec:' + tabId))['rec:' + tabId] || null;
}

// Steps of one tab arrive quickly one after another; handle them one at a time.
let teachingQueue = Promise.resolve();
function serially(fn) {
	const p = teachingQueue.then(fn);
	teachingQueue = p.catch(() => {});
	return p;
}

async function recordStep(tabId, msg, sender) {
	if (!(await isArmed(tabId))) return { ok: false };
	const host = normHost(msg.host);
	const rec = (await getRec(tabId)) || { host, topHost: hostOf(sender.tab.url), steps: [], kinds: [] };
	if (!host || !msg.step || rec.host !== host) {
		// No host, or a click in another frame (e.g. a settings layer opened in a new iframe): not supported.
		await disarm(tabId);
		await flashBadge(tabId, 'fail');
		return { ok: false };
	}
	const step = Object.fromEntries(STEP_FIELDS.map((f) => [f, msg.step[f] ?? null]));
	step.hosts ||= [];
	if (!rec.steps.length) step.generic = !!msg.step.generic;
	else if (typeof msg.step.checked === 'boolean') step.checked = msg.step.checked;
	const kind = ['accept', 'reject', 'save', 'settings', 'toggle'].includes(msg.kind) ? msg.kind : '';
	rec.steps.push(step);
	rec.kinds.push(kind);
	await chrome.storage.session.set({ ['rec:' + tabId]: rec });
	if (kind === 'accept' || kind === 'reject' || kind === 'save' || rec.steps.length >= MAX_STEPS) return finishTeaching(tabId);
	await broadcast(tabId, { type: 'cc:recording', steps: rec.steps.length }).catch(() => {});
	await setBadge(tabId, 'pick'); // the click may have started a navigation-like refresh of the badge
	return { ok: true };
}

/** Save the recorded steps as a rule and stop teaching (without steps, just stop). */
async function finishTeaching(tabId) {
	const rec = await getRec(tabId);
	if (!rec?.steps.length) return disarm(tabId);
	await chrome.storage.session.remove(['armed:' + tabId, 'rec:' + tabId]);
	await broadcast(tabId, { type: 'cc:disarm' }).catch(() => {});
	const [first, ...next] = rec.steps;
	const toggles = next.filter((s) => typeof s.checked === 'boolean').map((s) => s.checked);
	const rule = {
		id: newId(),
		host: rec.host,
		topHost: rec.topHost,
		container: first.container,
		hosts: first.hosts,
		selector: first.selector,
		text: first.text,
		generic: first.generic,
		action: actionOfSteps(rec.kinds, toggles),
		created: Date.now(),
	};
	if (next.length) rule.next = next;
	// Re-teaching a banner replaces its earlier rule with the same action; Accept and Reject can both be kept.
	await deleteRules(replacedBy(rule, await getRules()).map((r) => r.id));
	await saveRule(rule);
	// The icon shows Reject or Accept; without a guess, "OK" until the user answers in the bar.
	if (rule.action) await markDone(tabId, rule.action, rule.id);
	else await flashBadge(tabId, 'saved');
	// Ask Accept or Reject only when it could not be guessed (needed for sharing); the bar lives in the top frame.
	const last = next.length ? next[next.length - 1] : first;
	if (!rule.action) sendToFrame(tabId, 0, { type: 'cc:saved', id: rule.id, action: '', text: last.text || last.selector || '' });
	return { ok: true, rule };
}

/** Esc, the toolbar icon or a navigation while teaching: keep what was recorded, or just stop if nothing was. */
async function endTeaching(tabId) {
	return (await getRec(tabId))?.steps.length ? finishTeaching(tabId) : disarm(tabId);
}

// For tests: upload pending votes and download shared rules now.
globalThis.ccSync = () => syncNow();

// For tests: arm a tab (default: the active one) without clicking the toolbar icon.
globalThis.ccArm = async (tabId) => {
	tabId ??= (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
	await arm(tabId);
	return tabId;
};

chrome.action.onClicked.addListener(async (tab) => {
	if (await isArmed(tab.id)) await serially(() => endTeaching(tab.id));
	else await arm(tab.id);
});

chrome.tabs.onRemoved.addListener((tabId) => {
	chrome.storage.session.remove(['armed:' + tabId, 'done:' + tabId, 'rec:' + tabId]);
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
	if (info.status !== 'loading') return;
	if (info.url) chrome.storage.session.remove('done:' + tabId).then(() => refreshBadge(tabId));
	// A click that reloads or leaves the page (e.g. "Save" submitting a form) ends the teaching with what was recorded.
	if (await getRec(tabId)) await serially(() => finishTeaching(tabId));
});

// ---------- context menu on the toolbar icon ----------

// ---------- sharing ----------

/** Rules taught before Accept/Reject existed get a guessed action ('' when unsure; options asks the user). */
/** Guess the action of rules stored without one, and retry unclassified ones (the guesser may have improved). */
async function migrateActions() {
	for (const rule of await getRules()) {
		if (rule.action || rule.next?.length) continue; // a multi-step rule's action comes from its last steps, not the first text
		const action = guessAction(rule.text, rule.selector || '');
		if (action !== rule.action) await saveRule({ ...rule, action });
	}
}

/** Upload everything pending (including rules never shared), then download the shared list. */
async function syncNow({ force = true } = {}) {
	await migrateActions();
	await queueUnshared();
	await flush().catch((e) => console.warn(e));
	await syncShared({ force });
}

function periodicSync() {
	getUserId();
	chrome.alarms.create('sync', { periodInMinutes: 360 });
	syncNow({ force: false }).catch((e) => console.warn(e));
}

chrome.runtime.onStartup.addListener(periodicSync);
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === 'sync') syncNow({ force: false }).catch((e) => console.warn(e));
});
chrome.storage.onChanged.addListener((changes, area) => {
	onStorageChanged(changes, area).catch((e) => console.warn(e));
	if (area === 'sync' && changes.settings) {
		const [o, n] = [changes.settings.oldValue, changes.settings.newValue];
		if (n?.useShared && (!o?.useShared || o.serverUrl !== n.serverUrl)) syncShared({ force: true });
	}
});

/** Own rules plus qualifying shared rules for a frame on `host`. */
async function rulesFor(host, settings) {
	const own = await getRules();
	const picked = pickOwn(own, settings.choice);
	const mine = picked.filter((r) => hostMatches(r.host, host));
	const generic = picked.filter((r) => r.generic && !hostMatches(r.host, host));
	const shared = settings.useShared
		? applicableShared((await getShared()).rules, host, own, settings.minVotes, settings.choice, await getReported())
		: [];
	return { mine, rules: [...mine, ...generic, ...shared], sharedForHost: shared.filter((r) => hostMatches(r.host, host)) };
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
	periodicSync();
	// Firefox asks for data consent before anything is uploaded: show where to allow sharing.
	if (reason === 'install' && 'data_collection' in (await chrome.permissions.getAll())) {
		chrome.tabs.create({ url: chrome.runtime.getURL('options.html#sharing') });
	}
	chrome.contextMenus.removeAll(() => {
		chrome.contextMenus.create({ id: 'pick', title: 'Teach: click the cookie button on this page', contexts: ['action'] });
		chrome.contextMenus.create({ id: 'forget', title: 'Forget rules learned on this site', contexts: ['action'] });
		chrome.contextMenus.create({ id: 'toggle', title: 'Disable / enable on this site', contexts: ['action'] });
		const items = reportMenuItems(null, false);
		chrome.contextMenus.create({ id: 'report', contexts: ['action'], ...items.report });
		for (const [reason, title] of Object.entries(REPORT_REASONS)) {
			chrome.contextMenus.create({ id: 'report:' + reason, parentId: 'report', title, contexts: ['action'] });
		}
		chrome.contextMenus.create({ id: 'reportDdg', contexts: ['action'], title: 'Report to DuckDuckGo autoconsent…', ...items.reportDdg });
		refreshActiveMenu().catch(() => {});
	});
});

chrome.contextMenus.onClicked.addListener((info, tab) => onMenu(String(info.menuItemId), tab).catch((e) => console.warn(e)));

// For tests: the context menu can't be opened by the test.
globalThis.ccMenu = async (menuItemId, tabId) => onMenu(menuItemId, await chrome.tabs.get(tabId));

async function onMenu(menuItemId, tab) {
	const host = hostOf(tab.url);
	if (menuItemId.startsWith('report:')) {
		const done = (await chrome.storage.session.get('done:' + tab.id))['done:' + tab.id];
		if (!done?.shared) return flashBadge(tab.id, 'fail');
		await reportShared(done.shared, menuItemId.slice('report:'.length));
		return flashBadge(tab.id, 'saved');
	}
	if (menuItemId === 'reportDdg' && host) {
		const done = (await chrome.storage.session.get('done:' + tab.id))['done:' + tab.id];
		const url = autoconsentIssueUrl(host, done, { version: chrome.runtime.getManifest().version, browser: navigator.userAgent });
		return chrome.tabs.create({ url, index: tab.index + 1 });
	}
	if (menuItemId === 'pick') return arm(tab.id);
	if (menuItemId === 'forget') {
		const rules = await getRules();
		const ids = rules.filter((r) => hostMatches(r.host, host) || r.topHost === host).map((r) => r.id);
		await deleteRules(ids);
		return flashBadge(tab.id, ids.length ? 'saved' : 'fail');
	}
	if (menuItemId === 'toggle' && host) {
		const settings = await getSettings();
		const disabledSites = settings.disabledSites.includes(host)
			? settings.disabledSites.filter((s) => s !== host)
			: [...settings.disabledSites, host];
		await setSettings({ disabledSites });
		return refreshBadge(tab.id);
	}
}

// ---------- autoconsent backend ----------

let autoconsentRules;
function loadAutoconsentRules() {
	autoconsentRules ??= Promise.all(
		['autoconsent/compact-rules.json', 'autoconsent/rules.json'].map((f) => fetch(chrome.runtime.getURL(f)).then((r) => r.json())),
	).then(([compact, full]) => ({ compact, full: full.autoconsent }));
	return autoconsentRules;
}

async function autoconsentInit(msg, sender) {
	const tabId = sender.tab.id;
	const frameId = sender.frameId;
	const url = msg.url || sender.url;
	const frameHost = hostOf(sender.origin && sender.origin !== 'null' ? sender.origin : url);
	const [settings, armed] = await Promise.all([getSettings(), isArmed(tabId)]);
	const { mine, sharedForHost } = await rulesFor(frameHost, settings);
	const hasRule = mine.length > 0 || sharedForHost.length > 0;
	const enabled = settings.autoconsent && !armed && !hasRule && !isDisabled(settings, sender.tab.url);
	// "Reject or Accept" opts out where the CMP rule can; its heuristics may fall back to accepting.
	const autoAction = preferredAction(settings.choice) === 'accept' ? 'optIn' : 'optOut';
	let bundle = { autoconsent: [] };
	if (enabled) {
		const { compact, full } = await loadAutoconsentRules();
		bundle =
			autoAction === 'optIn'
				? { autoconsent: full }
				: { autoconsent: [], compact: filterCompactRules(compact, { url, mainFrame: frameId === 0 }) };
	}
	const config = {
		enabled,
		autoAction,
		enableHeuristicDetection: settings.heuristics,
		heuristicMode: settings.heuristics ? (settings.choice === 'reject' ? 'reject' : 'tier2') : 'off',
		enablePopupMutationObserver: true,
	};
	replyTo(sender, { type: 'initResp', rules: bundle, config });
}

async function autoconsentEval(msg, sender) {
	let result = false;
	try {
		const func = evalSnippets[msg.snippetId];
		if (func) {
			const [res] = await chrome.scripting.executeScript({
				target: { tabId: sender.tab.id, ...(sender.documentId ? { documentIds: [sender.documentId] } : { frameIds: [sender.frameId] }) },
				world: 'MAIN',
				func,
			});
			result = res?.result;
		}
	} catch (e) {
		console.warn('autoconsent eval failed', msg.snippetId, e);
	}
	replyTo(sender, { id: msg.id, type: 'evalResp', result });
}

/**
 * Something was clicked on this page; action is 'accept', 'reject' or '' (unknown). Cleared on navigation.
 * `by` is who clicked: a rule id ('s:<key>' for a shared rule) or 'autoconsent'.
 * Stored: `by` as 'shared' | 'own' | 'autoconsent' (the last click), and `shared`, the key of the last shared rule
 * that clicked here, for "Report a wrong click". For autoconsent also `cmp` (its rule name) and `cosmetic`,
 * for the GitHub issue.
 */
async function markDone(tabId, action, by = '', autoconsent = {}) {
	const key = 'done:' + tabId;
	by = String(by);
	const shared = by.startsWith('s:') ? by.slice(2) : (await chrome.storage.session.get(key))[key]?.shared;
	const done = { action: action || '', by: by === 'autoconsent' ? 'autoconsent' : by.startsWith('s:') ? 'shared' : 'own' };
	if (done.by === 'autoconsent') Object.assign(done, autoconsent);
	await chrome.storage.session.set({ [key]: { ...done, ...(shared && { shared }) } });
	await refreshBadge(tabId);
}

// ---------- messages ----------

async function handle(msg, sender) {
	const tabId = sender.tab?.id;
	switch (msg.type) {
		// --- ours ---
		case 'cc:state': {
			const [settings, armed, rec] = await Promise.all([getSettings(), isArmed(tabId), getRec(tabId)]);
			const disabled = isDisabled(settings, sender.tab.url);
			const { rules } = await rulesFor(normHost(msg.host), settings);
			return { armed, steps: rec?.steps.length || 0, disabled, rules: disabled ? [] : rules };
		}
		// --- from the options page ---
		case 'cc:syncNow':
			await syncNow();
			return getShared();
		case 'cc:newUserId':
			await newUserId();
			return { userId: await getUserId() };
		case 'cc:report':
			await reportShared(msg.key, msg.reason);
			return { ok: true };
		case 'cc:unreport':
			await unreport(msg.key);
			return { ok: true };
		case 'cc:step':
			return serially(() => recordStep(tabId, msg, sender));
		case 'cc:finish':
			// ifSteps: the content script saw the banner go away after that many steps; a later click wins.
			return serially(async () => {
				const rec = await getRec(tabId);
				if (!rec || (msg.ifSteps && rec.steps.length !== msg.ifSteps)) return { ok: false };
				return finishTeaching(tabId);
			});
		case 'cc:setAction': {
			const rule = (await getRules()).find((r) => r.id === msg.id);
			if (!rule || !['accept', 'reject'].includes(msg.action)) return { ok: false };
			await deleteRules(replacedBy({ ...rule, action: msg.action }, await getRules()).map((r) => r.id));
			await saveRule({ ...rule, action: msg.action });
			await markDone(tabId, msg.action, msg.id);
			return { ok: true };
		}
		case 'cc:forget':
			// "Forget" in the bar after teaching: the click was a mistake.
			await deleteRules([msg.id]);
			await chrome.storage.session.remove('done:' + tabId);
			await refreshBadge(tabId);
			return { ok: true };
		case 'cc:cancel':
			await serially(() => endTeaching(tabId));
			return { ok: true };
		case 'cc:unsafe':
			// A click refused as destructive: while teaching (no rule id) the top frame says why it wasn't remembered.
			console.warn('Cookies Whatever: refused to', msg.id ? `replay ${msg.id}` : 'remember a click', `on ${sender.url}:`, msg.reason);
			if (!msg.id) await chrome.tabs.sendMessage(tabId, { type: 'cc:hint', text: `Not remembered: ${msg.reason}` }, { frameId: 0 }).catch(() => {});
			return { ok: true };
		case 'cc:hit':
			await recordHit(msg.id);
			await markDone(tabId, msg.action, msg.id);
			return { ok: true };
		// --- autoconsent ---
		case 'init':
			return autoconsentInit(msg, sender);
		case 'eval':
			return autoconsentEval(msg, sender);
		case 'autoconsentDone':
			// Autoconsent opts out unless the user prefers accepting (see autoconsentInit); a cosmetic rule only hid the banner.
			return markDone(tabId, msg.isCosmetic ? '' : preferredAction((await getSettings()).choice), 'autoconsent', {
				cmp: String(msg.cmp || ''),
				cosmetic: !!msg.isCosmetic,
			});
		case 'autoconsentError':
			console.warn('autoconsent error', msg.details);
			return;
	}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	const fromOptions = sender.url?.startsWith(chrome.runtime.getURL('options.html'));
	if (fromOptions && ['cc:syncNow', 'cc:newUserId', 'cc:report', 'cc:unreport'].includes(msg.type)) {
		handle(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e.message || e) }));
		return true;
	}
	if (!sender.tab || fromOptions) return false;
	if (msg.type?.startsWith('cc:')) {
		handle(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e) }));
		return true;
	}
	handle(msg, sender).catch((e) => console.warn(e));
	return false;
});
