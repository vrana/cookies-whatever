// Rule and settings storage. Rules live in chrome.storage.sync (one key per rule, "r:<id>"),
// usage stats in chrome.storage.local (sync has tight write quotas).

export const DEFAULT_SETTINGS = {
	choice: 'reject', // what to click from shared rules and the autoconsent fallback: 'reject' | 'accept' | 'any'
	autoconsent: true, // DuckDuckGo autoconsent fallback for sites without a rule
	heuristics: false, // autoconsent heuristic detection of unknown banners
	disabledSites: [], // top-level hosts where nothing runs
	share: true, // upload own rules as votes
	useShared: true, // apply rules taught by others
	minVotes: 2, // distinct users needed before a shared rule is applied
	serverUrl: 'https://cookies.vrana.cz/api.php',
};

export function normHost(host) {
	return (host || '').toLowerCase().replace(/^www\./, '');
}

/** `host` is the rule's host or a subdomain of it. */
export function hostMatches(ruleHost, host) {
	host = normHost(host);
	return !!ruleHost && (host === ruleHost || host.endsWith('.' + ruleHost));
}

export async function getSettings() {
	const { settings } = await chrome.storage.sync.get('settings');
	const { autoAction, ...rest } = settings || {};
	// Before `choice` existed, autoAction 'optIn' meant the user prefers accepting.
	const migrated = rest.choice || autoAction !== 'optIn' ? {} : { choice: 'accept' };
	return { ...DEFAULT_SETTINGS, ...migrated, ...rest };
}

export async function setSettings(patch) {
	const settings = { ...(await getSettings()), ...patch };
	await chrome.storage.sync.set({ settings });
	return settings;
}

export async function getRules() {
	const all = await chrome.storage.sync.get(null);
	return Object.entries(all)
		.filter(([k]) => k.startsWith('r:'))
		.map(([, v]) => v)
		.sort((a, b) => b.created - a.created);
}

export async function saveRule(rule) {
	await chrome.storage.sync.set({ ['r:' + rule.id]: rule });
}

export async function deleteRules(ids) {
	await chrome.storage.sync.remove(ids.map((id) => 'r:' + id));
}

export async function getStats() {
	const { stats } = await chrome.storage.local.get('stats');
	return stats || {};
}

export async function recordHit(id) {
	const stats = await getStats();
	const s = stats[id] || { hits: 0 };
	stats[id] = { hits: s.hits + 1, lastUsed: Date.now() };
	await chrome.storage.local.set({ stats });
}

export function newId() {
	return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** Merge imported rules (by id) and settings. */
export async function importData(data) {
	if (!data || !Array.isArray(data.rules)) throw new Error('Not an export file: missing "rules" array');
	const items = {};
	for (const r of data.rules) {
		if (!r.id || !r.host || !(r.selector || r.text)) continue;
		const { shared, ...rule } = r; // not voted for under this user's id yet
		items['r:' + r.id] = rule;
	}
	if (data.settings) items.settings = { ...(await getSettings()), ...data.settings };
	await chrome.storage.sync.set(items);
	return Object.keys(items).filter((k) => k.startsWith('r:')).length;
}

export async function exportData() {
	return { version: 1, exported: new Date().toISOString(), settings: await getSettings(), rules: await getRules() };
}
