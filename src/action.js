// Classify a consent button as 'accept' or 'reject' ('' when unsure). Used as the initial guess when teaching;
// the user confirms or switches it.

import DANGER from '../server/danger.json' with { type: 'json' };

// Buttons never to click (Drop, Delete, Log out, Pay…), shared with the server, which refuses such votes.
const DANGER_TEXT = new RegExp(`(?<!\\p{L})(?:${DANGER.text.join('|')})`, 'iu');
const DANGER_ATTR = new RegExp(`(?<![a-z])(?:${DANGER.attr.join('|')})(?![a-z])`, 'i');

/**
 * Whether a button deletes, signs out, pays or sends something.
 * @param {string} text visible button text
 * @param {string} attrs id, name, value, href, labels… (not classes: frameworks put any word there)
 */
export function isDangerous(text, attrs = '') {
	return DANGER_TEXT.test(text || '') || DANGER_ATTR.test(attrs || '');
}

// Reject first: "nesouhlasím" contains "souhlas", "Alle ablehnen" vs. "Alle akzeptieren", etc.
const REJECT_TEXT = new RegExp(
	[
		'reject', 'decline', 'deny', 'refuse', 'disagree', 'opt[- ]?out', 'do not (?:accept|agree|consent)', "don'?t (?:accept|agree|allow)",
		'(?:only|strictly) (?:necessary|essential|required)', '(?:necessary|essential|required)(?: cookies)? only', 'continue without',
		'odmítn', 'odmietn', 'zamítn', 'zamietn', 'nesouhlas', 'nesúhlas', 'nezbytn', 'nevyhnutn', 'jen nutn', 'pouze nutn', 'bez souhlasu',
		'ablehn', 'verweiger', 'nur (?:notwendig|erforderlich|essenziell)', 'nicht zustimmen',
		'refuser', 'tout refuser', 'continuer sans', 'rechazar', 'rifiut', 'weiger', 'afwijzen', 'odrzu', 'nie zgadzam',
	].join('|'),
	'i',
);
const ACCEPT_TEXT = new RegExp(
	[
		'accept', 'agree', 'allow', 'consent', 'opt[- ]?in\\b', 'got it', '^ok(?:ay)?\\b', 'i understand', 'understood', 'continue', 'yes',
		'přijm', 'prijm', 'souhlas', 'súhlas', 'povol', 'rozumím', 'rozumiem', 'beru na vědomí',
		'akzept', 'zustimm', 'einverstanden', 'zulassen', 'erlauben', 'verstanden',
		'accepter', "j'accepte", 'autoriser', 'aceptar', 'accett', 'akkoord', 'accepteren', 'akceptuj', 'zgadzam', 'zaakceptuj',
	].join('|'),
	'i',
);
// Opens settings rather than deciding ("Manage consent" would otherwise look like accept).
const SETTINGS_TEXT = /settings|customi[sz]e|manage|preferences|more options|details|nastaven|přizpůsob|spravovat|einstellungen|anpassen|verwalten|paramètres|personnaliser|configur|impostazioni|instellingen|ustawienia/i;
// Attribute values (ids, classes, data-testid, …): only unambiguous English words; "cookie"/"consent" appear everywhere.
// Reject first: "disagree" contains "agree", "disallow" contains "allow".
const REJECT_ATTR = /reject|decline|deny|refuse|disagree|disallow|necessary|essential|opt-?out/i;
const ACCEPT_ATTR = /accept|agree|allow|opt-?in/i;

/**
 * @param {string} text visible button text
 * @param {string} attrs button attributes / selector, space separated
 */
export function guessAction(text, attrs = '') {
	const t = (text || '').trim();
	if (t) {
		if (REJECT_TEXT.test(t)) return 'reject';
		if (SETTINGS_TEXT.test(t)) return '';
		if (ACCEPT_TEXT.test(t)) return 'accept';
	}
	if (REJECT_ATTR.test(attrs)) return 'reject';
	if (ACCEPT_ATTR.test(attrs)) return 'accept';
	return '';
}

// Confirms the choices made in a settings layer ("Save my choices", "Allow selection"); checked before Accept,
// because "Allow selection" would otherwise look like accepting everything.
const SELECTION_TEXT = /selection|selected|choices|my choice|výběr|vybran|výber|auswahl|sélection|selección|selezion|selectie|wybran/i;
const SAVE_TEXT = /save|confirm|submit|apply|uložit|potvrdit|uložiť|potvrdiť|speichern|bestätigen|übernehmen|enregistrer|valider|confirmer|guardar|confirmar|salva|conferma|opslaan|bevestigen|zapisz|potwierdź/i;

/**
 * What a click while teaching means:
 * 'accept' / 'reject' decides (teaching ends), 'save' confirms a settings layer (ends), 'settings' opens more (continues),
 * '' unknown (ends when the banner goes away).
 */
export function classifyStep(text, attrs = '') {
	const t = (text || '').trim();
	if (t && SELECTION_TEXT.test(t)) return 'save';
	const action = guessAction(t, attrs);
	if (action) return action;
	if (t && SAVE_TEXT.test(t)) return 'save';
	if (t && SETTINGS_TEXT.test(t)) return 'settings';
	return '';
}

/**
 * The action of a multi-step rule from the kinds of its steps ('toggle' for a switch) and the switches' target states.
 * A decision wins; "save" after turning every switch off is Reject, after turning every switch on Accept.
 */
export function actionOfSteps(kinds, toggles) {
	const last = kinds[kinds.length - 1];
	if (last === 'accept' || last === 'reject') return last;
	if (last === 'save' && toggles.length) {
		if (toggles.every((c) => c === false)) return 'reject';
		if (toggles.every((c) => c === true)) return 'accept';
	}
	return '';
}

/** Attribute values that say what an element does, for isDangerous(). */
export function dangerAttrsOf(el) {
	return ['id', 'name', 'value', 'href', 'formaction', 'aria-label', 'title', 'data-action'].map((a) => el.getAttribute?.(a) || '').join(' ');
}

/** Attribute values of an element worth classifying. */
export function attrsOf(el) {
	return ['id', 'class', 'name', 'value', 'aria-label', 'title', 'data-testid', 'data-test', 'data-action', 'data-role', 'data-selector', 'data-cookiefirst-action']
		.map((a) => el.getAttribute?.(a) || '')
		.join(' ');
}
