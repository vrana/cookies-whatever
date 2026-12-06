// Unit tests for pure functions (no browser).
import assert from 'node:assert/strict';
import { actionOfSteps, classifyStep, guessAction, isDangerous } from '../src/action.js';
import { applicableShared, ruleKey } from '../src/share.js';
import { pickOwn, replacedBy } from '../src/rules.js';
import { autoconsentIssueUrl } from '../src/issue.js';

let failures = 0;
const pending = [];
function test(name, fn) {
	const run = async () => {
		try {
			await fn();
			console.log(`ok   ${name}`);
		} catch (e) {
			failures++;
			console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
		}
	};
	pending.push(run());
}

test('guessAction from button text', () => {
	const cases = {
		reject: ['Reject all', 'Decline', 'Deny', 'Only necessary', 'Necessary cookies only', 'Continue without accepting', 'Odmítnout vše', 'Nesouhlasím', 'Pouze nezbytné', 'Alle ablehnen', 'Nur notwendige', 'Tout refuser', 'Rechazar todo', 'Do not consent', 'Opt out', 'Opt-out', 'Optout', 'Zamítnout vše', 'Zamietnuť všetko'],
		accept: ['Opt in', 'Opt-in', 'Accept all', 'Accept All Cookies', 'I agree', 'Allow all', 'OK', 'Got it!', 'Souhlasím', 'Přijmout vše', 'Rozumím', 'Alle akzeptieren', 'Einverstanden', "J'accepte", 'Aceptar', 'Consent', 'Continue'],
		'': ['Settings', 'Nastavení', 'Manage consent', 'Customize', 'More options', 'Einstellungen', 'Close', '×', ''],
	};
	for (const [expected, texts] of Object.entries(cases)) {
		for (const t of texts) assert.equal(guessAction(t), expected, JSON.stringify(t));
	}
});

test('isDangerous: never Drop, Delete, Log out, Pay; consent buttons pass', () => {
	for (const t of ['Drop', 'Truncate', 'Delete account', 'Smazat', 'Odstranit', 'Odhlásit', 'Löschen', 'Abmelden', 'Supprimer', 'Usuń', 'Pay now', 'Jetzt kaufen', 'Unsubscribe', 'Log out'])
		assert.equal(isDangerous(t), true, t);
	for (const a of ['drop', 'logout', '/account/delete', 'btn-remove']) assert.equal(isDangerous('', a), true, a);
	for (const t of ['Reject all', 'Accept all', 'Odmítnout vše', 'Zamítnout vše', 'Přijmout vše', 'Souhlasím', 'Uložit nastavení', 'Nur notwendige', 'Alle akzeptieren',
		'Tout refuser', 'Rechazar todo', 'Rifiuta tutto', 'Salva ed esci', 'Accetta e chiudi', 'Personalizovat', 'Zobrazit podrobnosti', 'Weiter ohne Einwilligung', 'OK', '×'])
		assert.equal(isDangerous(t), false, t);
	for (const a of ['dropdown', 'onetrust-reject-all-handler', 'border', 'CybotCookiebotDialogBodyButtonDecline']) assert.equal(isDangerous('', a), false, a);
});

test('guessAction falls back to attributes', () => {
	assert.equal(guessAction('', 'uc-deny-all-button'), 'reject');
	assert.equal(guessAction('', 'actionButton-accept accept'), 'accept');
	assert.equal(guessAction('✓', 'btn cookie-consent__btn'), '', 'consent/cookie in attributes means nothing');
	assert.equal(guessAction('Souhlasím', 'btn-deny'), 'accept', 'text wins over attributes');
	assert.equal(guessAction('', 'btn-toggle-disagree didomi-button'), 'reject', 'disagree is not agree (Didomi)');
	assert.equal(guessAction('', 'cookies-disallow'), 'reject');
});

const r = (o) => ({ key: o.host + (o.action || ''), container: '#cookie-consent', hosts: [], selector: 'button', text: '', generic: false, votes: 0, accept: 0, reject: 0, ...o });

test('applicableShared filters by the preferred action and counts its votes', () => {
	const shared = [
		r({ host: 'a.test', action: 'reject', votes: 3, reject: 3 }),
		r({ host: 'a.test', selector: 'a', action: 'accept', votes: 5, accept: 5 }),
		r({ host: 'b.test', action: 'reject', votes: 3, reject: 2, accept: 1 }),
	];
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'reject').map((x) => x.action), ['reject']);
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'accept').map((x) => x.action), ['accept']);
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'any').map((x) => x.action), ['reject'], 'Reject or Accept: Reject where both apply');
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'accept-any').map((x) => x.action), ['accept'], 'Accept or Reject: Accept where both apply');
	assert.deepEqual(applicableShared(shared, 'a.test', [], 4, 'any').map((x) => x.action), ['accept'], 'the other action when the preferred one is below the threshold');
	assert.equal(applicableShared(shared, 'b.test', [], 3, 'accept-any').length, 1, 'accept-any counts all 3 and falls back to reject');
	assert.equal(applicableShared(shared, 'b.test', [], 3, 'reject').length, 0, 'only 2 reject votes');
	assert.equal(applicableShared(shared, 'b.test', [], 3, 'any').length, 1, 'any counts all 3');
	assert.equal(applicableShared(shared, 'www.a.test', [{ host: 'a.test' }], 1, 'any').length, 0, 'own rule for the host wins');
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'any', { 'a.testreject': 'wrong' }).map((x) => x.action), ['accept'], 'a reported rule is skipped');
});

test('autoconsentIssueUrl prefills an autoconsent issue with the host only', () => {
	const clicked = new URL(autoconsentIssueUrl('example.com', { by: 'autoconsent', cmp: 'didomi', action: 'reject' }, { version: '1.2' }));
	assert.equal(clicked.origin + clicked.pathname, 'https://github.com/duckduckgo/autoconsent/issues/new');
	assert.equal(clicked.searchParams.get('title'), 'example.com: wrong action by didomi');
	assert.match(clicked.searchParams.get('body'), /^Site: https:\/\/example\.com\/\nRule: didomi\nAction: reject\n/);
	assert.match(clicked.searchParams.get('body'), /extension 1\.2,/);
	assert.doesNotMatch(clicked.searchParams.get('body'), /Browser:/);
	const missed = new URL(autoconsentIssueUrl('example.com', null));
	assert.equal(missed.searchParams.get('title'), 'example.com: cookie popup not handled');
});

test('applicableShared generic rules', () => {
	const g = r({ host: 'x.test', action: 'reject', votes: 1, reject: 1, generic: true, genericVotes: 3 });
	const dup = { ...g, host: 'y.test', key: 'dup' };
	assert.equal(applicableShared([g, dup], 'z.test', [], 3, 'reject').length, 1, 'deduplicated by anchor + selector');
	assert.equal(applicableShared([g], 'z.test', [], 4, 'reject').length, 0, 'threshold');
	assert.equal(applicableShared([g], 'z.test', [], 2, 'accept').length, 0, 'other action');
	assert.equal(applicableShared([g], 'z.test', [{ host: 'q.test', container: '#cookie-consent' }], 2, 'reject').length, 0, 'own rule with the same anchor wins');
});

test('classifyStep: what a click while teaching means', () => {
	const cases = {
		reject: ['Reject all', 'Odmítnout vše'],
		accept: ['Accept all', 'OK'],
		save: ['Save my choices', 'Allow selection', 'Uložit nastavení', 'Confirm', 'Speichern'],
		settings: ['Cookie settings', 'Preferences', 'Manage options', 'Nastavení'],
		'': ['✓', '×', 'Close'],
	};
	for (const [expected, texts] of Object.entries(cases)) {
		for (const t of texts) assert.equal(classifyStep(t), expected, JSON.stringify(t));
	}
});

test('actionOfSteps: a decision wins, Save takes the switches', () => {
	assert.equal(actionOfSteps(['settings', 'reject'], []), 'reject');
	assert.equal(actionOfSteps(['settings', 'toggle', 'toggle', 'save'], [false, false]), 'reject');
	assert.equal(actionOfSteps(['settings', 'toggle', 'save'], [true]), 'accept');
	assert.equal(actionOfSteps(['settings', 'toggle', 'toggle', 'save'], [false, true]), '', 'mixed');
	assert.equal(actionOfSteps(['settings', 'save'], []), '', 'Save without switches');
	assert.equal(actionOfSteps(['settings'], []), '', 'ended by Done');
});

test('ruleKey: one-click rules keep their keys; steps match server/test.php', async () => {
	const rule = {
		host: 'layered.test',
		container: '#notice',
		hosts: [],
		selector: 'button.settings',
		text: 'Cookie settings',
		next: [
			{ container: '#notice', hosts: [], selector: 'input#analytics', text: 'Analytics', checked: false },
			{ container: null, hosts: ['#x'], selector: null, text: 'Uložit výběr' },
		],
	};
	assert.equal(await ruleKey(rule), 'abf6ce2a971f612bbeb9fb1db29159c576101eda38d012f78f8c7f4cfceb731b');
	assert.equal(await ruleKey({ ...rule, next: [] }), 'a80ac34e7fba8c1729894d7a7a46ef447f323c0e94b92c3406905074a372ea42');
	assert.equal(
		await ruleKey({ host: 'widget.test', container: '#cookie-consent', hosts: [], selector: 'div.actions > button:nth-of-type(3)', text: 'x' }),
		'a5648ca56d370dc07ea22a61c79eb2a452200d6086c99f008f6d96453f7771de',
	);
});

test('own rules: Accept and Reject of one banner are both kept, the preference picks', () => {
	const own = (o) => ({ host: 'a.test', container: '#cmp', hosts: [], created: 1, ...o });
	const rej = own({ id: 'r', action: 'reject', created: 1 });
	const acc = own({ id: 'a', action: 'accept', created: 2 });
	const other = own({ id: 'o', host: 'b.test', action: 'accept' });
	const ids = (rules) => rules.map((r) => r.id).sort().join();
	assert.equal(ids(pickOwn([rej, acc, other], 'reject')), 'o,r', 'one action only: clicked whatever the preference');
	assert.equal(ids(pickOwn([rej, acc, other], 'accept')), 'a,o');
	assert.equal(ids(pickOwn([rej, acc], 'any')), 'r', 'Reject or Accept: Reject');
	assert.equal(ids(pickOwn([rej, acc], 'accept-any')), 'a', 'Accept or Reject: Accept');
	assert.equal(ids(pickOwn([rej, own({ id: 'x', container: '#other', action: 'accept' })], 'accept')), 'r,x', 'another banner of the host');
	assert.equal(ids(replacedBy(own({ id: 'n', action: 'accept' }), [rej, acc, other])), 'a', 'same banner and action');
	assert.equal(ids(replacedBy(own({ id: 'n', action: '' }), [rej, acc, own({ id: 'u', action: '' })])), 'u', 'an unknown action replaces only an unknown one');
	assert.equal(ids(replacedBy(own({ id: 'n', action: 'reject' }), [own({ id: 'u', action: '' })])), '', 'and is not replaced by a known one');
});

await Promise.all(pending);
console.log(failures ? `\n${failures} unit test(s) failed` : '\nAll unit tests passed\n');
if (failures) process.exit(1);
