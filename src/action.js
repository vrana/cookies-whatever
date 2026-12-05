// Classify a consent button as 'accept' or 'reject' ('' when unsure). Used as the initial guess when teaching;
// the user confirms or switches it.

// Reject first: "nesouhlasím" contains "souhlas", "Alle ablehnen" vs. "Alle akzeptieren", etc.
const REJECT_TEXT = new RegExp(
	[
		'reject', 'decline', 'deny', 'refuse', 'disagree', 'opt[- ]?out', 'do not (?:accept|agree|consent)', "don'?t (?:accept|agree|allow)",
		'(?:only|strictly) (?:necessary|essential|required)', '(?:necessary|essential|required)(?: cookies)? only', 'continue without',
		'odmítn', 'odmietn', 'nesouhlas', 'nesúhlas', 'nezbytn', 'nevyhnutn', 'jen nutn', 'pouze nutn', 'bez souhlasu',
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
const REJECT_ATTR = /reject|decline|deny|refuse|necessary|essential|opt-?out/i;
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

/** Attribute values of an element worth classifying. */
export function attrsOf(el) {
	return ['id', 'class', 'name', 'value', 'aria-label', 'title', 'data-testid', 'data-test', 'data-action', 'data-role', 'data-selector', 'data-cookiefirst-action']
		.map((a) => el.getAttribute?.(a) || '')
		.join(' ');
}
