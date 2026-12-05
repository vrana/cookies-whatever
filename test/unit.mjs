// Unit tests for pure functions (no browser).
import assert from 'node:assert/strict';
import { guessAction } from '../src/action.js';
import { applicableShared } from '../src/share.js';

let failures = 0;
function test(name, fn) {
	try {
		fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		failures++;
		console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
	}
}

test('guessAction from button text', () => {
	const cases = {
		reject: ['Reject all', 'Decline', 'Deny', 'Only necessary', 'Necessary cookies only', 'Continue without accepting', 'Odmítnout vše', 'Nesouhlasím', 'Pouze nezbytné', 'Alle ablehnen', 'Nur notwendige', 'Tout refuser', 'Rechazar todo', 'Do not consent', 'Opt out', 'Opt-out', 'Optout'],
		accept: ['Opt in', 'Opt-in', 'Accept all', 'Accept All Cookies', 'I agree', 'Allow all', 'OK', 'Got it!', 'Souhlasím', 'Přijmout vše', 'Rozumím', 'Alle akzeptieren', 'Einverstanden', "J'accepte", 'Aceptar', 'Consent', 'Continue'],
		'': ['Settings', 'Nastavení', 'Manage consent', 'Customize', 'More options', 'Einstellungen', 'Close', '×', ''],
	};
	for (const [expected, texts] of Object.entries(cases)) {
		for (const t of texts) assert.equal(guessAction(t), expected, JSON.stringify(t));
	}
});

test('guessAction falls back to attributes', () => {
	assert.equal(guessAction('', 'uc-deny-all-button'), 'reject');
	assert.equal(guessAction('', 'actionButton-accept accept'), 'accept');
	assert.equal(guessAction('✓', 'btn cookie-consent__btn'), '', 'consent/cookie in attributes means nothing');
	assert.equal(guessAction('Souhlasím', 'btn-deny'), 'accept', 'text wins over attributes');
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
	assert.deepEqual(applicableShared(shared, 'a.test', [], 2, 'any').map((x) => x.action), ['accept', 'reject'], 'most votes first');
	assert.equal(applicableShared(shared, 'b.test', [], 3, 'reject').length, 0, 'only 2 reject votes');
	assert.equal(applicableShared(shared, 'b.test', [], 3, 'any').length, 1, 'any counts all 3');
	assert.equal(applicableShared(shared, 'www.a.test', [{ host: 'a.test' }], 1, 'any').length, 0, 'own rule for the host wins');
});

test('applicableShared generic rules', () => {
	const g = r({ host: 'x.test', action: 'reject', votes: 1, reject: 1, generic: true, genericVotes: 3 });
	const dup = { ...g, host: 'y.test', key: 'dup' };
	assert.equal(applicableShared([g, dup], 'z.test', [], 3, 'reject').length, 1, 'deduplicated by anchor + selector');
	assert.equal(applicableShared([g], 'z.test', [], 4, 'reject').length, 0, 'threshold');
	assert.equal(applicableShared([g], 'z.test', [], 2, 'accept').length, 0, 'other action');
	assert.equal(applicableShared([g], 'z.test', [{ host: 'q.test', container: '#cookie-consent' }], 2, 'reject').length, 0, 'own rule with the same anchor wins');
});

console.log(failures ? `\n${failures} unit test(s) failed` : '\nAll unit tests passed\n');
if (failures) process.exit(1);
