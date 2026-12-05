import { evalSnippets, filterCompactRules } from '@duckduckgo/autoconsent';
import { getRules, getSettings, hostMatches, newId, normHost, recordHit, saveRule, setSettings, deleteRules } from './rules.js';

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

async function refreshBadge(tabId) {
	if (await isArmed(tabId)) return setBadge(tabId, 'pick');
	const tab = await chrome.tabs.get(tabId).catch(() => null);
	if (!tab) return;
	const settings = await getSettings();
	const done = (await chrome.storage.session.get('done:' + tabId))['done:' + tabId];
	setBadge(tabId, isDisabled(settings, tab.url) ? 'off' : done ? 'done' : '');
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

// For tests: arm the active tab without clicking the toolbar icon.
globalThis.ccArm = async () => {
	const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
	await arm(tab.id);
	return tab.id;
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

chrome.runtime.onInstalled.addListener(() => {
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
	const [settings, rules, armed] = await Promise.all([getSettings(), getRules(), isArmed(tabId)]);
	const ownRule = rules.some((r) => hostMatches(r.host, frameHost));
	const enabled = settings.autoconsent && !armed && !ownRule && !isDisabled(settings, sender.tab.url);
	let bundle = { autoconsent: [] };
	if (enabled) {
		const { compact, full } = await loadAutoconsentRules();
		bundle =
			settings.autoAction === 'optIn'
				? { autoconsent: full }
				: { autoconsent: [], compact: filterCompactRules(compact, { url, mainFrame: frameId === 0 }) };
	}
	const config = {
		enabled,
		autoAction: settings.autoAction,
		enableHeuristicDetection: settings.heuristics,
		heuristicMode: settings.heuristics ? (settings.autoAction === 'optIn' ? 'tier2' : 'reject') : 'off',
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

async function markDone(tabId, what) {
	await chrome.storage.session.set({ ['done:' + tabId]: what });
	refreshBadge(tabId);
}

// ---------- messages ----------

async function handle(msg, sender) {
	const tabId = sender.tab?.id;
	switch (msg.type) {
		// --- ours ---
		case 'cc:state': {
			const [settings, rules, armed] = await Promise.all([getSettings(), getRules(), isArmed(tabId)]);
			const disabled = isDisabled(settings, sender.tab.url);
			const own = rules.filter((r) => hostMatches(r.host, msg.host));
			const generic = rules.filter((r) => r.generic && !hostMatches(r.host, msg.host));
			return { armed, disabled, rules: disabled ? [] : [...own, ...generic], ownCount: own.length };
		}
		case 'cc:picked': {
			const rule = {
				id: newId(),
				host: normHost(msg.host),
				topHost: hostOf(sender.tab.url),
				...msg.rule,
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
			await flashBadge(tabId, 'saved');
			return { ok: true, rule };
		}
		case 'cc:cancel':
			await disarm(tabId);
			return { ok: true };
		case 'cc:hit':
			await recordHit(msg.id);
			await markDone(tabId, 'rule');
			return { ok: true };
		// --- autoconsent ---
		case 'init':
			return autoconsentInit(msg, sender);
		case 'eval':
			return autoconsentEval(msg, sender);
		case 'autoconsentDone':
			return markDone(tabId, msg.cmp);
		case 'autoconsentError':
			console.warn('autoconsent error', msg.details);
			return;
	}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (!sender.tab) return false;
	if (msg.type?.startsWith('cc:')) {
		handle(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e) }));
		return true;
	}
	handle(msg, sender).catch((e) => console.warn(e));
	return false;
});
