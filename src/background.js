import { evalSnippets, filterCompactRules } from '@duckduckgo/autoconsent';
import { getRules, getSettings, hostMatches, newId, normHost, recordHit, saveRule, setSettings, deleteRules } from './rules.js';
import { applicableShared, flush, getShared, getUserId, newUserId, onStorageChanged, queueUnshared, syncShared } from './share.js';
import { guessAction } from './action.js';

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
	if (await isArmed(tabId)) {
		await setIcon(tabId, null);
		return setBadge(tabId, 'pick');
	}
	const tab = await chrome.tabs.get(tabId).catch(() => null);
	if (!tab) return;
	const settings = await getSettings();
	const disabled = isDisabled(settings, tab.url);
	const action = !disabled && ACTION_ICONS[done?.action] ? done.action : null;
	await setIcon(tabId, action);
	// The icon shows a known action; the ✓ badge covers clicks whose action is unknown.
	setBadge(tabId, disabled ? 'off' : action ? '' : done ? 'done' : '');
}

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

async function arm(tabId) {
	await chrome.storage.session.set({ ['armed:' + tabId]: true });
	try {
		await broadcast(tabId, { type: 'cc:arm' });
	} catch {
		// No content script yet (tab opened before install/update): inject it and retry.
		try {
			await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
			await broadcast(tabId, { type: 'cc:arm' });
		} catch {
			await chrome.storage.session.remove('armed:' + tabId);
			return flashBadge(tabId, 'fail'); // chrome://, Web Store, ...
		}
	}
	await setBadge(tabId, 'pick');
}

async function disarm(tabId) {
	await chrome.storage.session.remove('armed:' + tabId);
	await broadcast(tabId, { type: 'cc:disarm' }).catch(() => {});
	await refreshBadge(tabId);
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
	if (await isArmed(tab.id)) await disarm(tab.id);
	else await arm(tab.id);
});

chrome.tabs.onRemoved.addListener((tabId) => {
	chrome.storage.session.remove(['armed:' + tabId, 'done:' + tabId]);
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
	if (info.status === 'loading' && info.url) {
		chrome.storage.session.remove('done:' + tabId).then(() => refreshBadge(tabId));
	}
});

// ---------- context menu on the toolbar icon ----------

// ---------- sharing ----------

/** Rules taught before Accept/Reject existed get a guessed action ('' when unsure; options asks the user). */
/** Guess the action of rules stored without one, and retry unclassified ones (the guesser may have improved). */
async function migrateActions() {
	for (const rule of await getRules()) {
		if (rule.action) continue;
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
	const mine = own.filter((r) => hostMatches(r.host, host));
	const generic = own.filter((r) => r.generic && !hostMatches(r.host, host));
	const shared = settings.useShared ? applicableShared((await getShared()).rules, host, own, settings.minVotes, settings.choice) : [];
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
	});
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
	const host = hostOf(tab.url);
	if (info.menuItemId === 'pick') return arm(tab.id);
	if (info.menuItemId === 'forget') {
		const rules = await getRules();
		const ids = rules.filter((r) => hostMatches(r.host, host) || r.topHost === host).map((r) => r.id);
		await deleteRules(ids);
		return flashBadge(tab.id, ids.length ? 'saved' : 'fail');
	}
	if (info.menuItemId === 'toggle' && host) {
		const settings = await getSettings();
		const disabledSites = settings.disabledSites.includes(host)
			? settings.disabledSites.filter((s) => s !== host)
			: [...settings.disabledSites, host];
		await setSettings({ disabledSites });
		return refreshBadge(tab.id);
	}
});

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
	const autoAction = settings.choice === 'accept' ? 'optIn' : 'optOut';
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
	sendToFrame(tabId, frameId, { type: 'initResp', rules: bundle, config });
}

async function autoconsentEval(msg, sender) {
	const tabId = sender.tab.id;
	const frameId = sender.frameId;
	let result = false;
	try {
		const func = evalSnippets[msg.snippetId];
		if (func) {
			const [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: 'MAIN', func });
			result = res?.result;
		}
	} catch (e) {
		console.warn('autoconsent eval failed', msg.snippetId, e);
	}
	sendToFrame(tabId, frameId, { id: msg.id, type: 'evalResp', result });
}

/** Something was clicked on this page; action is 'accept', 'reject' or '' (unknown). Cleared on navigation. */
async function markDone(tabId, action) {
	await chrome.storage.session.set({ ['done:' + tabId]: { action: action || '' } });
	await refreshBadge(tabId);
}

// ---------- messages ----------

async function handle(msg, sender) {
	const tabId = sender.tab?.id;
	switch (msg.type) {
		// --- ours ---
		case 'cc:state': {
			const [settings, armed] = await Promise.all([getSettings(), isArmed(tabId)]);
			const disabled = isDisabled(settings, sender.tab.url);
			const { rules } = await rulesFor(normHost(msg.host), settings);
			return { armed, disabled, rules: disabled ? [] : rules };
		}
		// --- from the options page ---
		case 'cc:syncNow':
			await syncNow();
			return getShared();
		case 'cc:newUserId':
			await newUserId();
			return { userId: await getUserId() };
		case 'cc:picked': {
			const rule = {
				id: newId(),
				host: normHost(msg.host),
				topHost: hostOf(sender.tab.url),
				...msg.rule,
				action: ['accept', 'reject'].includes(msg.rule?.action) ? msg.rule.action : '',
				created: Date.now(),
			};
			if (!rule.host) {
				await disarm(tabId);
				await flashBadge(tabId, 'fail');
				return { ok: false };
			}
			// Replace earlier rules for the same host + anchor (re-teaching a site overrides).
			const old = (await getRules()).filter(
				(r) => r.host === rule.host && (r.container || r.hosts?.[0] || '') === (rule.container || rule.hosts?.[0] || ''),
			);
			await deleteRules(old.map((r) => r.id));
			await saveRule(rule);
			await chrome.storage.session.remove('armed:' + tabId);
			await broadcast(tabId, { type: 'cc:disarm' }).catch(() => {});
			// The icon shows Reject or Accept; without a guess, "OK" until the user answers in the bar.
			if (rule.action) await markDone(tabId, rule.action);
			else await flashBadge(tabId, 'saved');
			// Ask Accept or Reject only when it could not be guessed (needed for sharing); the bar lives in the top frame.
			if (!rule.action) sendToFrame(tabId, 0, { type: 'cc:saved', id: rule.id, action: rule.action, text: rule.text || rule.selector || '' });
			return { ok: true, rule };
		}
		case 'cc:setAction': {
			const rule = (await getRules()).find((r) => r.id === msg.id);
			if (!rule || !['accept', 'reject'].includes(msg.action)) return { ok: false };
			await saveRule({ ...rule, action: msg.action });
			await markDone(tabId, msg.action);
			return { ok: true };
		}
		case 'cc:cancel':
			await disarm(tabId);
			return { ok: true };
		case 'cc:hit':
			await recordHit(msg.id);
			await markDone(tabId, msg.action);
			return { ok: true };
		// --- autoconsent ---
		case 'init':
			return autoconsentInit(msg, sender);
		case 'eval':
			return autoconsentEval(msg, sender);
		case 'autoconsentDone':
			// Autoconsent opts out unless the user prefers accepting (see autoconsentInit); a cosmetic rule only hid the banner.
			return markDone(tabId, msg.isCosmetic ? '' : (await getSettings()).choice === 'accept' ? 'accept' : 'reject');
		case 'autoconsentError':
			console.warn('autoconsent error', msg.details);
			return;
	}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	const fromOptions = sender.url?.startsWith(chrome.runtime.getURL('options.html'));
	if (fromOptions && (msg.type === 'cc:syncNow' || msg.type === 'cc:newUserId')) {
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
