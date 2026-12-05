import { deleteRules, exportData, getRules, getSettings, getStats, importData, saveRule, setSettings } from './rules.js';

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children);
	return e;
}

function status(text) {
	$('status').textContent = text;
	setTimeout(() => ($('status').textContent = ''), 3000);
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
		tbody.append(el('tr', {}, el('td', { colSpan: 9, className: 'empty', textContent: rules.length ? 'No match.' : 'No rules yet.' })));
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
			return el('td', {}, input);
		};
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
				el('td', { title: hosts }, generic),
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
	$('autoAction').value = s.autoAction;
	$('heuristics').checked = s.heuristics;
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
$('autoAction').addEventListener('change', (e) => setSettings({ autoAction: e.target.value }).then(() => status('Saved')));
$('heuristics').addEventListener('change', (e) => setSettings({ heuristics: e.target.checked }).then(() => status('Saved')));
$('filter').addEventListener('input', renderRules);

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
});

renderRules();
renderSettings();
