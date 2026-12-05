import { deleteRules, eitherAction, exportData, getRules, getSettings, getStats, importData, saveRule, setSettings } from './rules.js';
import { DATA_COLLECTION, REPORT_REASONS, consentGranted, effectiveVotes, getReported, getShared, getUserId } from './share.js';

const $ = (id) => document.getElementById(id);
let consentNeeded = false; // Firefox 140+: uploading needs the browser's data consent
chrome.permissions.getAll().then((p) => {
	consentNeeded = 'data_collection' in p;
	$('consentHint').hidden = !consentNeeded;
});

function el(tag, props = {}, ...children) {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children);
	return e;
}

function status(text) {
	$('status').textContent = text;
	setTimeout(() => ($('status').textContent = ''), 3000);
}

/** A further step of a multi-step rule, for display: its text (or selector), and for a switch the state it is set to. */
function stepLabel(s) {
	const state = s.checked === true ? ' (on)' : s.checked === false ? ' (off)' : '';
	return (s.text || s.selector || '?') + state;
}

/** The selector of a step, prefixed by its container when that differs from the first step's. */
function stepSelector(s, first) {
	return (s.container && s.container !== first.container ? s.container + ' ' : '') + (s.selector || '');
}

function fmtDate(ts) {
	return ts ? new Date(ts).toLocaleString() : '';
}

async function renderRules() {
	const [rules, stats] = await Promise.all([getRules(), getStats()]);
	const q = $('filter').value.trim().toLowerCase();
	const shown = rules.filter((r) => !q || r.host.includes(q) || (r.topHost || '').includes(q));
	const tbody = $('rules');
	tbody.replaceChildren();
	if (!shown.length) {
		tbody.append(el('tr', {}, el('td', { colSpan: 11, className: 'empty', textContent: rules.length ? 'No match.' : 'No rules yet.' })));
		return;
	}
	for (const r of shown) {
		const edit = (field) => {
			const input = el('input', { type: 'text', value: r[field] || '', placeholder: field === 'container' ? '(whole page)' : '' });
			input.addEventListener('change', async () => {
				r[field] = input.value.trim() || null;
				await saveRule(r);
				status('Saved');
			});
			const td = el('td', {}, input);
			// The further steps of a multi-step rule: their selectors are editable too, the texts are shown below.
			for (const step of r.next || []) {
				if (field === 'selector') {
					const sub = el('input', { type: 'text', value: step.selector || '', title: 'Then: ' + stepLabel(step) });
					sub.addEventListener('change', async () => {
						step.selector = sub.value.trim() || null;
						await saveRule(r);
						status('Saved');
					});
					td.append(sub);
				} else if (field === 'text') {
					td.append(el('div', { className: 'step', textContent: '→ ' + stepLabel(step) }));
				}
			}
			return td;
		};
		const action = el('select', { className: r.action ? '' : 'unset', title: r.action ? '' : 'Choose Accept or Reject to share this rule' });
		if (!r.action) action.append(el('option', { value: '', textContent: '?' }));
		action.append(el('option', { value: 'reject', textContent: 'Reject' }), el('option', { value: 'accept', textContent: 'Accept' }));
		action.value = r.action || '';
		action.addEventListener('change', async () => {
			r.action = action.value;
			await saveRule(r);
			status('Saved');
		});
		const generic = el('input', { type: 'checkbox', checked: !!r.generic });
		generic.addEventListener('change', async () => {
			r.generic = generic.checked;
			await saveRule(r);
			status('Saved');
		});
		const del = el('button', { textContent: 'Delete' });
		del.addEventListener('click', async () => {
			await deleteRules([r.id]);
			renderRules();
		});
		const s = stats[r.id] || {};
		const hosts = r.hosts?.length ? ` (shadow: ${r.hosts.join(' » ')})` : '';
		tbody.append(
			el(
				'tr',
				{},
				el('td', { textContent: r.host }),
				el('td', { textContent: r.topHost && r.topHost !== r.host ? r.topHost : '' }),
				edit('container'),
				edit('selector'),
				edit('text'),
				el('td', {}, action),
				el('td', { title: hosts }, generic),
				el('td', {
					textContent: r.shared ? '✓' : '',
					title: r.shared ? 'Uploaded as your vote' : 'Not uploaded (sharing off, no Accept/Reject chosen, private host, or pending)',
				}),
				el('td', { className: 'num', textContent: s.hits || 0 }),
				el('td', { className: 'num', textContent: fmtDate(s.lastUsed) }),
				el('td', {}, del),
			),
		);
	}
}

async function renderSettings() {
	const s = await getSettings();
	$('autoconsent').checked = s.autoconsent;
	$('choice').value = s.choice;
	$('heuristics').checked = s.heuristics;
	// Firefox: the box is ticked only when the browser's data consent is granted too.
	$('share').checked = s.share && (await consentGranted());
	$('useShared').checked = s.useShared;
	$('minVotes').value = s.minVotes;
	$('serverUrl').value = s.serverUrl;
	$('userId').textContent = await getUserId();
	const ul = $('sites');
	ul.replaceChildren();
	if (!s.disabledSites.length) ul.append(el('li', { className: 'empty', textContent: 'None.' }));
	for (const host of s.disabledSites) {
		const btn = el('button', { textContent: 'Enable' });
		btn.addEventListener('click', async () => {
			await setSettings({ disabledSites: (await getSettings()).disabledSites.filter((h) => h !== host) });
			renderSettings();
		});
		ul.append(el('li', {}, host + ' ', btn));
	}
}

$('autoconsent').addEventListener('change', (e) => setSettings({ autoconsent: e.target.checked }).then(() => status('Saved')));
$('choice').addEventListener('change', (e) => setSettings({ choice: e.target.value }).then(() => status('Saved')));
$('heuristics').addEventListener('change', (e) => setSettings({ heuristics: e.target.checked }).then(() => status('Saved')));
$('filter').addEventListener('input', renderRules);
$('share').addEventListener('change', async (e) => {
	const share = e.target.checked;
	// Firefox asks for its built-in data consent; the request has to start in this click, before any await.
	const granted = share && consentNeeded ? chrome.permissions.request({ data_collection: DATA_COLLECTION }) : true;
	if (!(await granted)) {
		e.target.checked = false;
		return;
	}
	await setSettings({ share });
	status('Saved');
	if (share) message('cc:syncNow').catch(() => {}); // upload what was taught so far
});
$('useShared').addEventListener('change', (e) => setSettings({ useShared: e.target.checked }).then(() => status('Saved')));
$('minVotes').addEventListener('change', (e) => {
	const n = Math.min(50, Math.max(1, Math.round(Number(e.target.value)) || 1));
	e.target.value = n;
	setSettings({ minVotes: n }).then(() => status('Saved'));
});
$('serverUrl').addEventListener('change', (e) => {
	try {
		const url = new URL(e.target.value.trim());
		if (!/^https?:$/.test(url.protocol)) throw new Error();
		setSettings({ serverUrl: url.href }).then(() => status('Saved'));
	} catch {
		alert('Invalid URL');
	}
});
$('sharedFilter').addEventListener('input', renderShared);

async function message(type, data = {}) {
	const res = await chrome.runtime.sendMessage({ type, ...data });
	if (res?.error) throw new Error(res.error);
	return res;
}

$('syncNow').addEventListener('click', async () => {
	$('syncNow').disabled = true;
	try {
		await message('cc:syncNow');
	} catch (err) {
		alert('Sync failed: ' + err.message);
	}
	$('syncNow').disabled = false;
});

$('newId').addEventListener('click', async () => {
	if (!confirm('Withdraw your votes, switch to a new random ID and vote again under it?')) return;
	$('newId').disabled = true;
	try {
		await message('cc:newUserId');
		status('New ID');
	} catch (err) {
		alert(err.message);
	}
	$('newId').disabled = false;
	renderSettings();
});

async function renderShared() {
	const [{ rules = [], fetched, error, tried }, settings, reported] = await Promise.all([getShared(), getSettings(), getReported()]);
	const applies = (r) =>
		!reported[r.key] &&
		(effectiveVotes(r, settings.choice) >= settings.minVotes ||
			(r.generic && (r.genericVotes || 0) >= settings.minVotes && (eitherAction(settings.choice) || r.action === settings.choice)));
	let info = 'Shared rules are off.';
	if (settings.useShared) {
		info = fetched
			? `Last sync ${fmtDate(fetched)}: ${rules.length} shared rules, ${rules.filter(applies).length} applied at your threshold.`
			: 'Not synced yet.';
		if (error) info += ` Last attempt ${fmtDate(tried)} failed: ${error}`;
	}
	$('syncInfo').textContent = info;
	const q = $('sharedFilter').value.trim().toLowerCase();
	const shown = rules.filter((r) => !q || r.host.includes(q)).sort((a, b) => b.votes - a.votes || a.host.localeCompare(b.host));
	$('sharedCount').textContent = q ? `${shown.length} of ${rules.length}` : '';
	const tbody = $('shared');
	tbody.replaceChildren();
	if (!shown.length) tbody.append(el('tr', {}, el('td', { colSpan: 9, className: 'empty', textContent: 'No shared rules.' })));
	for (const r of shown.slice(0, 500)) {
		const shadow = r.hosts?.length ? ` (shadow: ${r.hosts.join(' » ')})` : '';
		tbody.append(
			el(
				'tr',
				{},
				el('td', { textContent: r.host }),
				el('td', {}, el('code', { textContent: (r.container || '') + shadow })),
				el('td', {}, el('code', { textContent: [r.selector || '', ...(r.next || []).map((s) => stepSelector(s, r))].join('\n') })),
				el('td', { textContent: [r.text, ...(r.next || []).map((s) => '→ ' + stepLabel(s))].join('\n') }),
				el('td', { textContent: [r.reject && `reject ${r.reject}`, r.accept && `accept ${r.accept}`].filter(Boolean).join(', ') }),
				el('td', { textContent: r.generic ? `yes (${r.genericVotes} across sites)` : '' }),
				el('td', { className: 'num', textContent: r.votes }),
				el('td', { textContent: applies(r) ? '✓' : '' }),
				el('td', {}, reportCell(r.key, reported[r.key])),
			),
		);
	}
}

/** Report a wrong shared rule (a reason select), or for a reported one: what was reported and "Use again". */
function reportCell(key, reason) {
	const fail = (err) => alert('Report failed: ' + err.message);
	if (reason) {
		return el(
			'span',
			{ title: REPORT_REASONS[reason] || '', textContent: 'Reported, not applied for you ' },
			el('button', { textContent: 'Use again', onclick: () => message('cc:unreport', { key }).catch(fail) }),
		);
	}
	const select = el(
		'select',
		{ className: 'report', title: 'Report this rule' },
		el('option', { value: '', textContent: 'Report…' }),
		...Object.entries(REPORT_REASONS).map(([value, textContent]) => el('option', { value, textContent })),
	);
	select.addEventListener('change', () => {
		if (select.value) message('cc:report', { key, reason: select.value }).catch(fail);
	});
	return select;
}

$('export').addEventListener('click', async () => {
	const blob = new Blob([JSON.stringify(await exportData(), null, '\t')], { type: 'application/json' });
	const a = el('a', { href: URL.createObjectURL(blob), download: `cookies-whatever-rules-${new Date().toISOString().slice(0, 10)}.json` });
	a.click();
	URL.revokeObjectURL(a.href);
});
$('import').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
	const file = e.target.files[0];
	e.target.value = '';
	if (!file) return;
	try {
		const n = await importData(JSON.parse(await file.text()));
		status(`Imported ${n} rules`);
	} catch (err) {
		alert('Import failed: ' + err.message);
	}
	renderRules();
	renderSettings();
});

chrome.storage.onChanged.addListener(() => {
	renderRules();
	renderSettings();
	renderShared();
});

renderRules();
renderSettings();
renderShared();
