// Pure DOM helpers: turning a clicked element into a replayable rule, and finding it again.

import { attrsOf, classifyStep, dangerAttrsOf, isDangerous } from './action.js';

const BANNER_WORDS = /cookie|consent|gdpr|cmp|privacy|onetrust|didomi|cookiebot|usercentrics|quantcast|truste|trustarc|cookielaw|sourcepoint|iubenda|klaro|osano|termly|complianz|borlabs/i;
const CLICKABLE = 'button, a[href], [role=button], [role=link], input[type=submit], input[type=button], [onclick], label';
const ATTRS = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-selector', 'data-action', 'data-role', 'name', 'aria-label'];

/** Heuristic: does this id/class look hand-written (stable across page loads) rather than generated? */
export function isStableToken(token) {
	if (!token || token.length > 48) return false;
	if (/\d{3,}/.test(token)) return false;
	if (/^[a-z]{1,2}\d+$/i.test(token)) return false; // minified class names like c39, x7
	if (/^(css|sc|jsx|emotion|svelte|astro|tw|ng)-/i.test(token)) return false;
	if (/^(hover|focus|active|selected|open|show|hidden|visible|is-|has-)/i.test(token)) return false;
	// Segments mixing letters and digits ("a1b2c", "x9f3k2") are typical of CSS modules / hashes.
	return !token.split(/[-_]+/).some((part) => part.length >= 5 && /\d/.test(part) && /[a-z]/i.test(part));
}

export function normText(el) {
	// A checkbox or radio is named by its label, not by its value ("on").
	const label = /^(checkbox|radio)$/.test(el.type) && el.localName === 'input' ? [...(el.labels || [])].map((l) => l.innerText).join(' ') : '';
	const text = label || (el.innerText ?? el.textContent ?? '');
	return (text || el.value || el.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function isBannerish(selector) {
	return !!selector && BANNER_WORDS.test(selector);
}

function stableClasses(el) {
	return [...el.classList].filter(isStableToken);
}

function basePart(el) {
	const tag = el.localName;
	const classes = stableClasses(el).slice(0, 3);
	return tag + classes.map((c) => '.' + CSS.escape(c)).join('');
}

function nthPart(el) {
	const tag = el.localName;
	const parent = el.parentElement;
	if (!parent) return tag;
	const same = [...parent.children].filter((c) => c.localName === tag);
	return same.length === 1 ? tag : `${tag}:nth-of-type(${same.indexOf(el) + 1})`;
}

/** Candidate simple selectors for one element, most preferred first. */
function candidates(el) {
	const out = [];
	if (el.id && isStableToken(el.id)) out.push('#' + CSS.escape(el.id));
	for (const attr of ATTRS) {
		const v = el.getAttribute(attr);
		if (v && v.length <= 60 && (attr === 'aria-label' || isStableToken(v.replace(/\s+/g, '-')))) {
			out.push(`${el.localName}[${attr}="${CSS.escape(v)}"]`);
		}
	}
	const base = basePart(el);
	if (base !== el.localName) out.push(base);
	out.push(el.localName);
	return out;
}

function uniqueIn(root, selector, el) {
	try {
		const found = root.querySelectorAll(selector);
		return found.length === 1 && found[0] === el;
	} catch {
		return false;
	}
}

/** Shortest-ish selector that resolves to exactly `el` when queried from `root`. */
export function buildSelector(el, root) {
	let chain = '';
	let node = el;
	while (node && node !== root && node.nodeType === 1) {
		for (const cand of candidates(node)) {
			const sel = chain ? `${cand} > ${chain}` : cand;
			if (uniqueIn(root, sel, el)) return sel;
		}
		chain = chain ? `${nthPart(node)} > ${chain}` : nthPart(node);
		node = node.parentElement;
	}
	const sel = root.nodeType === 1 ? `:scope > ${chain}` : chain;
	return uniqueIn(root, sel, el) ? sel : null;
}

/** Selector identifying an element within its own tree, unique there, or null. */
function fingerprint(el) {
	const root = el.getRootNode();
	const options = [];
	if (el.id && isStableToken(el.id)) options.push('#' + CSS.escape(el.id));
	const classes = stableClasses(el);
	const keyword = classes.filter((c) => BANNER_WORDS.test(c));
	if (keyword.length) options.push(el.localName + keyword.slice(0, 2).map((c) => '.' + CSS.escape(c)).join(''));
	if (classes.length) options.push(el.localName + classes.slice(0, 3).map((c) => '.' + CSS.escape(c)).join(''));
	for (const attr of ['data-testid', 'aria-label', 'aria-labelledby']) {
		const v = el.getAttribute(attr);
		if (v && BANNER_WORDS.test(v)) options.push(`${el.localName}[${attr}="${CSS.escape(v)}"]`);
	}
	return options.find((sel) => uniqueIn(root, sel, el)) || null;
}

function looksLikeBanner(el) {
	if (el.localName === 'dialog') return true;
	const role = el.getAttribute('role');
	if (role === 'dialog' || role === 'alertdialog') return true;
	if (BANNER_WORDS.test(el.id) || BANNER_WORDS.test(el.getAttribute('class') || '')) return true;
	const pos = getComputedStyle(el).position;
	return pos === 'fixed' || pos === 'sticky';
}

/**
 * Outermost banner-like ancestor of `el` (within el's own tree) that has a usable fingerprint.
 * One whose fingerprint has a consent word wins over an outer one without it, so the rule can be generic.
 */
export function findBannerContainer(el) {
	let best = null;
	let named = null;
	for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
		if (!looksLikeBanner(node)) continue;
		const fp = fingerprint(node);
		if (!fp) continue;
		best = { el: node, selector: fp };
		if (isBannerish(fp)) named = best;
	}
	return named || best;
}

/** Resolve the element the user actually meant to click from a click event path. */
export function clickableFrom(target) {
	return target.closest?.(CLICKABLE) || target;
}

/**
 * Describe a clicked element as a rule (without id/host bookkeeping).
 * Shadow DOM: `hosts` is the chain of shadow hosts from the document down; `selector` is relative to the last shadow root.
 */
export function describe(el) {
	const hosts = [];
	let inner = el;
	let tree = el.getRootNode();
	const shadowTrees = [];
	while (tree instanceof ShadowRoot) {
		shadowTrees.unshift({ host: tree.host, tree });
		tree = tree.host.getRootNode();
	}
	let container = null;
	let root = document;
	if (shadowTrees.length) {
		// Top-level host is located in the document; maybe inside a banner container.
		const topHost = shadowTrees[0].host;
		const c = findBannerContainer(topHost);
		if (c) {
			container = c.selector;
			root = c.el;
		}
		for (const { host } of shadowTrees) {
			const sel = buildSelector(host, root);
			if (!sel) return null;
			hosts.push(sel);
			root = host.shadowRoot;
		}
	} else {
		const c = findBannerContainer(inner);
		if (c) {
			container = c.selector;
			root = c.el;
		}
	}
	const selector = buildSelector(inner, root);
	const text = normText(inner);
	if (!selector && !text) return null;
	const anchor = container || hosts[0] || null;
	return { selector, text, container, hosts, generic: isBannerish(anchor) };
}

/** On/off state of a checkbox, radio button or ARIA switch; null for anything else. */
export function toggleState(el) {
	if (el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio')) return el.checked;
	const aria = el.getAttribute?.('aria-checked') ?? el.getAttribute?.('aria-pressed');
	return aria === 'true' ? true : aria === 'false' ? false : null;
}

/** A switch counts as visible when it or one of its labels is (custom switches often hide the real checkbox). */
export function isToggleVisible(el) {
	return isVisible(el) || [...(el.labels || [])].some(isVisible);
}

export function isVisible(el) {
	if (!el.isConnected) return false;
	const rect = el.getBoundingClientRect();
	if (rect.width === 0 || rect.height === 0) return false;
	const style = getComputedStyle(el);
	return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
}

/** Find the element a rule points at in the current document, or null. */
export function resolve(rule) {
	let root = document;
	try {
		if (rule.container) {
			root = document.querySelector(rule.container);
			if (!root) return null;
		}
		for (const h of rule.hosts || []) {
			const host = root.querySelector(h);
			root = host?.shadowRoot;
			if (!root) return null;
		}
		if (rule.selector) {
			const el = root.querySelector(rule.selector);
			if (el) return el;
		}
	} catch {
		return null;
	}
	if (rule.text) {
		for (const el of root.querySelectorAll(CLICKABLE)) {
			if (normText(el) === rule.text) return el;
		}
	}
	return null;
}

/** Whether the rule's banner anchor is present (used to decide if a generic rule applies here). */
export function anchorPresent(rule) {
	const anchor = rule.container || rule.hosts?.[0];
	if (!anchor) return false;
	try {
		return !!document.querySelector(anchor);
	} catch {
		return false;
	}
}

/** Whether an ancestor of `el` (across shadow roots) is named like a consent banner (id, class, aria-label). */
function inConsentNamed(el) {
	for (let node = el; node; node = node.parentElement || node.getRootNode?.().host) {
		if (node.nodeType !== 1) continue;
		if ([node.id, node.getAttribute('class'), node.getAttribute('aria-label')].some((v) => v && BANNER_WORDS.test(v))) return true;
	}
	return false;
}

const NOT_EDITABLE = /^(hidden|checkbox|radio|submit|button|reset|image)$/;

/**
 * Why a click on `el` must not be taught or replayed, or '' when it may be: a button that deletes, signs out or pays
 * (Adminer's Drop), one asking "are you sure", or one submitting a form with fields to fill (Save in an edit form),
 * unless that sits in a consent-named banner (sites built as one page-wide form).
 */
export function unsafeReason(el) {
	const text = normText(el);
	if (isDangerous(text, dangerAttrsOf(el))) return `"${text || el.getAttribute('name') || el.localName}" looks destructive`;
	if (/\bconfirm\s*\(/.test(el.getAttribute('onclick') || '') || el.hasAttribute('data-confirm')) return 'it asks for confirmation';
	const submits = (el.localName === 'button' && el.type === 'submit') || (el.localName === 'input' && /^(submit|image)$/.test(el.type));
	if (submits && el.form && !inConsentNamed(el)) {
		const editable = [...el.form.elements].some((f) => (f.localName === 'textarea' || f.localName === 'select' || (f.localName === 'input' && !NOT_EDITABLE.test(f.type))) && isVisible(f));
		if (editable) return 'it submits a form';
	}
	return '';
}

/**
 * Whether `el` looks like part of a consent banner: a known consent word in its text or attributes, a switch, or a
 * consent-named ancestor. Shared rules come from strangers, so they only click such elements.
 */
export function consentLike(el, toggle = false) {
	return toggle || !!classifyStep(normText(el), attrsOf(el)) || inConsentNamed(el);
}
