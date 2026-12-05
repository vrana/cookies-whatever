// Shared rules: upload own rules as votes, download everyone's rules, merge them into replay.
// Server: server/public/api.php. No per-site requests are ever made; the whole list is downloaded.
import { getRules, getSettings, hostMatches, saveRule } from './rules.js';

/** Identity of a rule. Must match ruleKey() in server/lib.php. */
export async function ruleKey(rule) {
	const json = JSON.stringify([rule.host, rule.container || '', rule.hosts || [], rule.selector || '', rule.selector ? '' : rule.text || '']);
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId() {
	return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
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
	const { host, container, hosts, selector, text, generic } = rule;
	return { host, container: container || null, hosts: hosts || [], selector: selector || null, text: text || '', generic: !!generic };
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
	const same = queue.findIndex((o) => o.key === op.key);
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
export function flush() {
	flushing ??= doFlush().finally(() => (flushing = null));
	return flushing;
}

async function doFlush() {
	const settings = await getSettings();
	const user = await getUserId();
	for (;;) {
		const [op] = await getQueue();
		if (!op) return;
		try {
			const data = await post(settings.serverUrl, op.action, op.action === 'vote' ? { user, rule: op.rule } : { user, key: op.key });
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
		if (!rule.shared && (await ruleKey(rule)) === key) await saveRule({ ...rule, shared: true });
	}
}

async function queueVote(rule) {
	if (isPrivateHost(rule.host)) return;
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
	let touched = false;
	for (const [k, { oldValue, newValue }] of Object.entries(changes)) {
		if (k === 'settings' && settings.share && !oldValue?.share && newValue?.share) {
			for (const rule of await getRules()) if (!rule.shared) await queueVote(rule);
			touched = true;
		}
		if (!k.startsWith('r:')) continue;
		const oldKey = oldValue ? await ruleKey(oldValue) : null;
		const newKey = newValue ? await ruleKey(newValue) : null;
		if (oldValue?.shared && oldKey !== newKey) {
			await queueUnvote(oldValue);
			touched = true;
		}
		if (newValue && settings.share && (!newValue.shared || oldKey !== newKey)) {
			await queueVote(newValue);
			touched = true;
		}
	}
	if (touched) flush().catch((e) => console.warn(e));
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
 * Shared rules to use in a frame on `host`, given the user's own rules and threshold.
 * Own rules win: shared host rules are skipped when the user has a rule for the host, shared generic rules when
 * the user has a rule with the same anchor.
 */
export function applicableShared(shared, host, ownRules, minVotes) {
	const ownForHost = ownRules.some((r) => hostMatches(r.host, host));
	const ownAnchors = new Set(ownRules.map(anchorOf).filter(Boolean));
	const out = [];
	const seenGeneric = new Set();
	for (const r of shared) {
		if (hostMatches(r.host, host)) {
			if (!ownForHost && r.votes >= minVotes) out.push({ ...r, id: 's:' + r.key });
		} else if (r.generic && (r.genericVotes || 0) >= minVotes && !ownAnchors.has(anchorOf(r))) {
			const sig = JSON.stringify([r.container, r.hosts, r.selector]);
			if (seenGeneric.has(sig)) continue;
			seenGeneric.add(sig);
			out.push({ ...r, id: 's:' + r.key });
		}
	}
	return out;
}
