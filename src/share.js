// Shared rules: upload own rules as votes, download everyone's rules, merge them into replay.
// Server: server/public/api.php. No per-site requests are ever made; the whole list is downloaded.
import { eitherAction, getRules, getSettings, hostMatches, preferredAction, saveRule } from './rules.js';

/** A step as it enters the rule key: the same shape as the first step, plus a switch's target state. */
function stepKey(s) {
	return [s.container || '', s.hosts || [], s.selector || '', s.selector ? '' : s.text || '', typeof s.checked === 'boolean' ? s.checked : null];
}

/**
 * Identity of a rule. Must match ruleKey() in server/lib.php.
 * One-step rules keep the key they had before multi-step rules existed; further steps (`next`) are appended.
 */
export async function ruleKey(rule) {
	const parts = [rule.host, rule.container || '', rule.hosts || [], rule.selector || '', rule.selector ? '' : rule.text || ''];
	if (rule.next?.length) parts.push(rule.next.map(stepKey));
	const json = JSON.stringify(parts);
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId() {
	return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Firefox's built-in data consent (Firefox 140+): uploading needs these optional data_collection permissions,
 * which the user grants from the options page. Keep in sync with data_collection_permissions in build.mjs.
 */
export const DATA_COLLECTION = ['browsingActivity', 'websiteActivity'];

/** Whether the browser lets us upload. Browsers without data consent (Chrome) report no data_collection: allowed. */
export async function consentGranted() {
	const { data_collection: granted } = await chrome.permissions.getAll();
	return !granted || DATA_COLLECTION.every((t) => granted.includes(t));
}

/** Uploading is on: the user's setting plus, in Firefox, the browser's data consent. */
export async function sharingAllowed(settings) {
	return !!settings.share && (await consentGranted());
}

/** Random user id, shared by the user's Chrome profiles via storage.sync so one person is one vote. */
export async function getUserId() {
	const { userId } = await chrome.storage.sync.get('userId');
	if (userId) return userId;
	const id = randomId();
	await chrome.storage.sync.set({ userId: id });
	return id;
}

/** Hosts that should never leave the machine (intranets, IPs, localhost). */
export function isPrivateHost(host) {
	return (
		!host.includes('.') ||
		/^\d+(\.\d+){3}$/.test(host) ||
		host.includes(':') ||
		/\.(local|localhost|lan|home|internal|intranet|corp|private)$/.test(host)
	);
}

/** Exactly what is sent to the server for a rule (no topHost, no stats). */
function payload(rule) {
	const { host, container, hosts, selector, text, generic, action, next } = rule;
	const out = { host, container: container || null, hosts: hosts || [], selector: selector || null, text: text || '', generic: !!generic, action };
	if (next?.length) {
		out.next = next.map((s) => ({
			container: s.container || null,
			hosts: s.hosts || [],
			selector: s.selector || null,
			text: s.text || '',
			checked: typeof s.checked === 'boolean' ? s.checked : null,
		}));
	}
	return out;
}

// ---------- upload queue ----------

async function getQueue() {
	return (await chrome.storage.local.get('pending')).pending || [];
}

async function setQueue(pending) {
	await chrome.storage.local.set({ pending });
}

/** Add a vote/unvote; a pending opposite operation for the same key cancels out. */
async function enqueue(op) {
	const queue = await getQueue();
	const votes = ['vote', 'unvote'];
	const same = votes.includes(op.action)
		? queue.findIndex((o, i) => votes.includes(o.action) && o.key === op.key && !(i === 0 && sending?.key === o.key && sending.action === o.action))
		: -1;
	if (same >= 0) {
		const prev = queue.splice(same, 1)[0];
		if (prev.action === 'vote' && op.action === 'unvote') return setQueue(queue); // never reached the server
	}
	queue.push(op);
	await setQueue(queue);
}

class Retry extends Error {}

async function post(serverUrl, action, body) {
	let res;
	try {
		res = await fetch(`${serverUrl}?action=${action}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
			credentials: 'omit',
		});
	} catch (e) {
		throw new Retry(String(e));
	}
	if (res.status === 429 || res.status >= 500) throw new Retry(`HTTP ${res.status}`);
	const data = await res.json().catch(() => ({}));
	if (!res.ok) console.warn('Cookies Whatever: server rejected', action, body, data.error);
	return res.ok ? data : null;
}

let flushing = null;
let sending = null; // the op being posted: it may reach the server, so a later opposite op must not cancel it
export function flush() {
	flushing ??= doFlush().finally(() => (flushing = null));
	return flushing;
}

async function doFlush() {
	const settings = await getSettings();
	if (!(await consentGranted())) return; // the queue waits until the user allows it
	const user = await getUserId();
	for (;;) {
		const [op] = await getQueue();
		if (!op) return;
		try {
			sending = op;
			const body = op.action === 'vote' ? { user, rule: op.rule } : op.action === 'report' ? { user, key: op.key, reason: op.reason } : { user, key: op.key };
			const data = await post(settings.serverUrl, op.action, body).finally(
				() => (sending = null),
			);
			if (op.action === 'vote' && data?.key && data.key !== op.key) {
				console.warn('Cookies Whatever: server key differs', op.key, data.key);
			}
			if (op.action === 'vote' && data) await markShared(op.key);
		} catch (e) {
			if (e instanceof Retry) return; // keep the queue, try again on the next alarm / change
			throw e;
		}
		const queue = await getQueue();
		if (queue[0]?.key === op.key && queue[0].action === op.action) queue.shift();
		await setQueue(queue);
	}
}

async function markShared(key) {
	for (const rule of await getRules()) {
		if (rule.shared || (await ruleKey(rule)) !== key) continue;
		// Re-read right before writing: a rule deleted meanwhile (e.g. replaced by re-teaching) must not come back.
		const current = (await chrome.storage.sync.get('r:' + rule.id))['r:' + rule.id];
		if (current && JSON.stringify(current) === JSON.stringify(rule)) await saveRule({ ...current, shared: true });
	}
}

/** Only rules the user has classified are shared: an unclassified vote would be useless to others. */
function shareable(rule) {
	return (rule.action === 'accept' || rule.action === 'reject') && !isPrivateHost(rule.host);
}

async function queueVote(rule) {
	if (!shareable(rule)) return;
	await enqueue({ action: 'vote', key: await ruleKey(rule), rule: payload(rule) });
}

async function queueUnvote(rule) {
	await enqueue({ action: 'unvote', key: await ruleKey(rule) });
}

/**
 * React to rule changes from anywhere (teaching, options edits/deletes, context menu, import, other devices):
 * new or changed rules are voted for, removed or changed shared rules are unvoted.
 */
export async function onStorageChanged(changes, area) {
	if (area !== 'sync') return;
	const settings = await getSettings();
	const share = await sharingAllowed(settings);
	let touched = false;
	for (const [k, { oldValue, newValue }] of Object.entries(changes)) {
		if (k === 'settings' && share && !oldValue?.share && newValue?.share) {
			for (const rule of await getRules()) if (!rule.shared) await queueVote(rule);
			touched = true;
		}
		if (!k.startsWith('r:')) continue;
		const oldKey = oldValue ? await ruleKey(oldValue) : null;
		const newKey = newValue ? await ruleKey(newValue) : null;
		// A rule not marked shared yet may still have its vote queued or on the way: withdraw it too.
		if (oldValue && oldKey !== newKey && (oldValue.shared || (share && shareable(oldValue)))) {
			await queueUnvote(oldValue);
			touched = true;
		}
		// The vote carries action and generic, so changing either re-votes.
		const changed = oldKey !== newKey || oldValue?.action !== newValue?.action || !!oldValue?.generic !== !!newValue?.generic;
		if (newValue && share && (!newValue.shared || changed)) {
			await queueVote(newValue);
			touched = true;
		}
	}
	if (touched) flush().catch((e) => console.warn(e));
}

/** Queue votes for classified rules that were never uploaded (taught before sharing, or while it was off). */
export async function queueUnshared() {
	if (!(await sharingAllowed(await getSettings()))) return;
	for (const rule of await getRules()) if (!rule.shared) await queueVote(rule);
}

/** Withdraw all votes under the current id, switch to a new random id and vote again. */
export async function newUserId() {
	await flush();
	const rules = (await getRules()).filter((r) => r.shared);
	for (const rule of rules) await queueUnvote(rule);
	await flush();
	if ((await getQueue()).length) throw new Error('Server not reachable; try again later.');
	await chrome.storage.sync.set({ userId: randomId() });
	for (const rule of rules) await queueVote(rule);
	await flush();
}

// ---------- reports ----------

/** Why a shared rule is wrong; the server stores these codes. */
export const REPORT_REASONS = {
	accepted: 'It accepted instead of rejecting',
	rejected: 'It rejected instead of accepting',
	wrong: 'It clicked something else',
	broke: 'It broke the page',
};

const MAX_REPORTED = 100; // keys kept in one storage.sync item (8 KB quota)

/** Shared rules this user reported, {key: reason}; they are not applied for this user. */
export async function getReported() {
	return (await chrome.storage.sync.get('reported')).reported || {};
}

/** Report a shared rule: stop applying it here at once and tell the server. */
export async function reportShared(key, reason) {
	if (!/^[0-9a-f]{64}$/.test(key) || !REPORT_REASONS[reason]) throw new Error('Invalid report');
	const reported = await getReported();
	delete reported[key];
	reported[key] = reason; // newest last
	const keys = Object.keys(reported);
	for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REPORTED))) delete reported[k];
	await chrome.storage.sync.set({ reported });
	await enqueue({ action: 'report', key, reason });
	flush().catch((e) => console.warn(e));
}

/** Apply a reported rule again (local only: the report stays on the server). */
export async function unreport(key) {
	const reported = await getReported();
	delete reported[key];
	await chrome.storage.sync.set({ reported });
}

// ---------- download ----------

export async function syncShared({ force = false } = {}) {
	const settings = await getSettings();
	if (!settings.useShared) return;
	try {
		// The HTTP cache handles ETag revalidation; "no-cache" forces a revalidation for "Sync now".
		const res = await fetch(`${settings.serverUrl}?action=rules`, { cache: force ? 'no-cache' : 'default', credentials: 'omit' });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = await res.json();
		if (!Array.isArray(data.rules)) throw new Error('Unexpected response');
		await chrome.storage.local.set({ shared: { fetched: Date.now(), rules: data.rules, error: null } });
	} catch (e) {
		const { shared } = await chrome.storage.local.get('shared');
		await chrome.storage.local.set({ shared: { ...(shared || { rules: [] }), error: String(e.message || e), tried: Date.now() } });
	}
}

export async function getShared() {
	return (await chrome.storage.local.get('shared')).shared || { rules: [] };
}

function anchorOf(rule) {
	return rule.container || rule.hosts?.[0] || '';
}

/**
 * Votes that count for the user's preference: with 'accept' / 'reject' only votes classifying the button that way,
 * and only when that is the majority; with either action ('any', 'accept-any') all votes.
 */
export function effectiveVotes(rule, choice) {
	if (eitherAction(choice)) return rule.votes;
	return rule.action === choice ? rule[choice] || 0 : 0;
}

/**
 * Shared rules to use in a frame on `host`, given the user's own rules, threshold and preferred action
 * ('reject' | 'accept' | 'any' | 'accept-any'): the preferred action first, then most votes first.
 * With either action, a host's rules of the other action are only used when none of the preferred one applies.
 * Own rules win: shared host rules are skipped when the user has a rule for the host, shared generic rules when
 * the user has a rule with the same anchor. Rules the user reported ({key: reason}) are skipped.
 */
export function applicableShared(shared, host, ownRules, minVotes, choice, reported = {}) {
	const ownForHost = ownRules.some((r) => hostMatches(r.host, host));
	const ownAnchors = new Set(ownRules.map(anchorOf).filter(Boolean));
	const out = [];
	const seenGeneric = new Set();
	for (const r of shared) {
		if (reported[r.key]) continue;
		const votes = effectiveVotes(r, choice);
		if (hostMatches(r.host, host)) {
			if (!ownForHost && votes >= minVotes) out.push({ ...r, id: 's:' + r.key, rank: votes });
		} else if (
			r.generic &&
			(r.genericVotes || 0) >= minVotes &&
			(eitherAction(choice) || r.action === choice) &&
			!ownAnchors.has(anchorOf(r))
		) {
			const sig = JSON.stringify([r.container, r.hosts, r.selector]);
			if (seenGeneric.has(sig)) continue;
			seenGeneric.add(sig);
			out.push({ ...r, id: 's:' + r.key, rank: r.genericVotes });
		}
	}
	const want = preferredAction(choice);
	const preferredForHost = out.some((r) => hostMatches(r.host, host) && r.action === want);
	return out
		.filter((r) => !preferredForHost || !hostMatches(r.host, host) || r.action === want)
		.sort((a, b) => (b.action === want) - (a.action === want) || b.rank - a.rank);
}
