import AutoConsent from '@duckduckgo/autoconsent';
import { anchorPresent, clickableFrom, consentLike, describe, isToggleVisible, isVisible, resolve, toggleState, unsafeReason } from './selector.js';
import { hostMatches } from './rules.js';
import { attrsOf, classifyStep } from './action.js';

// Runs in every frame (incl. cross-origin iframes). Guard against double injection (manifest + executeScript).
if (!globalThis.__cookiesWhateverLoaded) {
	globalThis.__cookiesWhateverLoaded = true;
	main();
}

function frameHost() {
	try {
		// about:blank / srcdoc frames inherit their creator's origin.
		return new URL(self.origin !== 'null' ? self.origin : location.href).hostname;
	} catch {
		return '';
	}
}

function send(msg) {
	try {
		return chrome.runtime.sendMessage(msg).catch(() => null);
	} catch {
		// The extension was reloaded or updated: this script is orphaned and its sendMessage throws synchronously.
		return Promise.resolve(null);
	}
}

function main() {
	const HOST = frameHost();
	const consent = new AutoConsent(send);

	chrome.runtime.onMessage.addListener((msg) => {
		if (msg.type === 'cc:arm') picker.arm(msg.steps);
		else if (msg.type === 'cc:recording') picker.setSteps(msg.steps);
		else if (msg.type === 'cc:hint') picker.flash(msg.text);
		else if (msg.type === 'cc:saved') showSavedBar(msg);
		else if (msg.type === 'cc:disarm') picker.disarm();
		else if (!msg.type?.startsWith('cc:')) consent.receiveMessageCallback(msg);
		return false;
	});

	// ---------- picker ----------
	// Teaching records one or more clicks in this frame. Each click is sent to the background as a step; the background
	// ends the recording on a deciding click (Accept / Reject / Save), and "Done", Esc or the toolbar icon end it too.

	const picker = {
		armed: false,
		steps: 0, // steps recorded so far (the background's count)
		box: null,
		label: null,
		text: null,
		done: null,
		last: null, // { el, time } of the last recorded click, to skip the click a <label> forwards to its control
		arm(steps = 0) {
			this.setSteps(steps);
			if (this.armed) return;
			const root = document.documentElement;
			if (!root) return addEventListener('DOMContentLoaded', () => this.arm(this.steps), { once: true });
			this.armed = true;
			this.box = document.createElement('div');
			this.box.style.cssText =
				'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #d97706;background:rgba(217,119,6,.15);border-radius:3px;display:none;box-sizing:border-box';
			root.appendChild(this.box);
			if (window === window.top) {
				this.label = document.createElement('div');
				this.label.style.cssText =
					'position:fixed;z-index:2147483647;pointer-events:none;top:8px;left:50%;transform:translateX(-50%);background:#d97706;color:#fff;font:600 13px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.3);display:flex;gap:10px;align-items:center';
				this.text = document.createElement('span');
				this.done = document.createElement('button');
				this.done.textContent = 'Done';
				this.done.style.cssText =
					'all:initial;pointer-events:auto;cursor:pointer;background:#fff;color:#92400e;font:600 12px/1.4 system-ui,sans-serif;padding:2px 10px;border-radius:4px';
				this.label.append(this.text, this.done);
				root.appendChild(this.label);
				this.setSteps(this.steps);
			}
			addEventListener('mousemove', this.onMove, true);
			addEventListener('click', this.onClick, true);
			addEventListener('keydown', this.onKey, true);
		},
		setSteps(steps) {
			this.steps = steps;
			if (!this.text) return;
			this.text.textContent = steps
				? `Step ${steps + 1}: click the next button (e.g. Reject all in the settings) · Esc finishes`
				: 'Click the cookie-banner button to remember it · Esc cancels';
			this.done.style.display = steps ? '' : 'none';
		},
		/** Show a message in the hint for a few seconds (top frame). */
		flash(message) {
			if (!this.text) return;
			this.text.textContent = message;
			clearTimeout(this.flashTimer);
			this.flashTimer = setTimeout(() => this.setSteps(this.steps), 4000);
		},
		disarm() {
			if (!this.armed) return;
			this.armed = false;
			this.box?.remove();
			this.label?.remove();
			this.box = this.label = this.text = this.done = this.last = null;
			removeEventListener('mousemove', picker.onMove, true);
			removeEventListener('click', picker.onClick, true);
			removeEventListener('keydown', picker.onKey, true);
		},
		onMove(e) {
			const path = e.composedPath();
			if (picker.label && path.includes(picker.label)) return;
			const el = clickableFrom(path[0]);
			const r = el.getBoundingClientRect?.();
			if (!r || !picker.box) return;
			Object.assign(picker.box.style, {
				display: 'block',
				left: r.left + 'px',
				top: r.top + 'px',
				width: r.width + 'px',
				height: r.height + 'px',
			});
		},
		onClick(e) {
			if (!e.isTrusted) return;
			const path = e.composedPath();
			if (picker.label && path.includes(picker.label)) {
				if (path.includes(picker.done)) {
					e.preventDefault();
					e.stopImmediatePropagation();
					send({ type: 'cc:finish' });
				}
				return;
			}
			// Describe synchronously, before the page's own handler changes the banner. The click is not prevented.
			const target = path[0];
			let el = clickableFrom(target);
			let checked; // a switch's state after this click
			const control = el.localName === 'label' ? el.control : null;
			const toggle = [target, el].find((t) => toggleState(t) !== null);
			if (toggle) {
				el = toggle;
				// A checkbox is already toggled when its click event runs; an ARIA switch's own handler hasn't run yet.
				checked = toggle.localName === 'input' ? toggle.checked : !toggleState(toggle);
			} else if (control && toggleState(control) !== null) {
				el = control;
				checked = !toggleState(control); // the label passes the click on to its control afterwards
			}
			const now = performance.now();
			if (picker.last?.el === el && now - picker.last.time < 500) return;
			picker.last = { el, time: now };
			// Never remember Drop, Delete, Log out, Pay… The click itself goes through: the user made it.
			const unsafe = unsafeReason(el);
			if (unsafe) {
				send({ type: 'cc:unsafe', reason: unsafe });
				return;
			}
			const step = describe(el);
			if (!step) {
				if (!picker.steps) {
					picker.disarm();
					send({ type: 'cc:cancel' });
				}
				return;
			}
			const kind = checked === undefined ? classifyStep(step.text, attrsOf(el)) : 'toggle';
			if (checked !== undefined) step.checked = checked;
			const steps = picker.steps + 1;
			if (kind === 'accept' || kind === 'reject' || kind === 'save') picker.disarm();
			send({ type: 'cc:step', host: HOST, step, kind });
			// A click of unknown meaning ("✓", "×") ends the teaching when the banner goes away.
			if (!kind) {
				setTimeout(() => {
					const box = step.container && document.querySelector(step.container);
					if (!isVisible(el) && !(box && isVisible(box))) send({ type: 'cc:finish', ifSteps: steps });
				}, 1500);
			}
		},
		onKey(e) {
			if (e.key === 'Escape') {
				picker.disarm();
				send({ type: 'cc:cancel' }); // the background keeps the steps recorded so far
			}
		},
	};

	// ---------- after teaching: confirm or switch Accept / Reject (top frame only) ----------

	let savedBar = null;
	function showSavedBar({ id, action, text }) {
		if (window !== window.top || !document.documentElement) return;
		savedBar?.remove();
		const host = document.createElement('div');
		host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:8px;left:50%;transform:translateX(-50%)';
		const root = host.attachShadow({ mode: 'open' });
		root.innerHTML = `<style>
			.bar { font: 13px/1.4 system-ui, sans-serif; color: #111; background: #fff; border: 2px solid #16a34a; border-radius: 8px;
				box-shadow: 0 2px 12px rgba(0,0,0,.25); padding: 8px 10px; display: flex; gap: 8px; align-items: center; }
			.ask { border-color: #d97706; }
			q { font-weight: 600; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: bottom; }
			button { font: inherit; padding: 3px 12px; border-radius: 5px; border: 1px solid #888; background: #fff; color: #111; cursor: pointer; }
			button.on { background: #16a34a; border-color: #16a34a; color: #fff; }
			button.x { border: 0; padding: 0 4px; font-size: 16px; color: #666; background: none; }
			button.forget { border-color: transparent; color: #666; text-decoration: underline; padding: 3px 4px; }
		</style><div class="bar"><span class="msg"></span><button data-a="reject">Reject</button><button data-a="accept">Accept</button><button class="forget" title="Delete this rule: the click was a mistake">Forget</button><button class="x" title="Close">×</button></div>`;
		const bar = root.querySelector('.bar');
		const msg = root.querySelector('.msg');
		const q = document.createElement('q');
		q.textContent = text;
		const render = (a) => {
			bar.classList.toggle('ask', !a);
			msg.replaceChildren(a ? 'Remembered ' : 'Is ', q, a ? ' as' : ' Accept or Reject?');
			for (const b of root.querySelectorAll('[data-a]')) b.classList.toggle('on', b.dataset.a === a);
		};
		render(action);
		let timer;
		const close = () => {
			host.remove();
			if (savedBar === host) savedBar = null;
		};
		const autoClose = (ms) => {
			clearTimeout(timer);
			timer = setTimeout(close, ms);
		};
		root.addEventListener('click', (e) => {
			e.stopPropagation();
			const b = e.target.closest('button');
			if (!b) return;
			if (b.classList.contains('x')) return close();
			if (b.classList.contains('forget')) {
				send({ type: 'cc:forget', id });
				action = 'forgotten';
				bar.classList.remove('ask');
				msg.replaceChildren('Forgot ', q);
				for (const other of root.querySelectorAll('button:not(.x)')) other.remove();
				return autoClose(1500);
			}
			action = b.dataset.a;
			render(action);
			send({ type: 'cc:setAction', id, action });
			autoClose(1500);
		});
		host.addEventListener('mouseenter', () => clearTimeout(timer));
		host.addEventListener('mouseleave', () => action && autoClose(4000));
		document.documentElement.appendChild(host);
		savedBar = host;
		if (action) autoClose(10000); // an unclassified rule waits for an answer
	}

	// ---------- replay ----------
	// A rule clicks its first step once the element is visible. A multi-step rule then waits for each further step
	// (e.g. "Reject all" in the settings layer its first click opened) and gives up if one doesn't show up in time.

	const STEP_TIMEOUT = 10000;
	const LATE_RETRY = 500; // after load: time for handlers bound at the end of the page

	/** Clicked before the page's scripts ran? Server-rendered banners are visible before their handlers exist. */
	function clickEarly(el) {
		el.click();
		return document.readyState === 'complete' ? null : el;
	}

	const replay = {
		rules: [],
		done: new Set(),
		progress: new Map(), // rule id -> { i: index into rule.next, until: give-up time }
		early: new Map(), // rule id -> { el, next }: a click before load, repeated once after load if it did nothing
		loaded: 0,
		observer: null,
		deadline: Infinity,
		pending: false,
		start(rules) {
			this.rules = rules;
			if (!rules.length) return;
			const setDeadline = () => {
				this.loaded = Date.now();
				this.deadline = this.loaded + 20000;
			};
			if (document.readyState === 'complete') setDeadline();
			else addEventListener('load', setDeadline, { once: true });
			this.observer = new MutationObserver(() => this.schedule());
			this.observer.observe(document, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden'],
			});
			this.schedule();
		},
		schedule() {
			if (this.pending) return;
			this.pending = true;
			setTimeout(() => {
				this.pending = false;
				this.run();
			}, 100);
		},
		stop() {
			this.observer?.disconnect();
			this.observer = null;
		},
		run() {
			const now = Date.now();
			if (now > this.deadline && !this.progress.size && !this.early.size) return this.stop();
			if (picker.armed) return;
			if (this.loaded && now >= this.loaded + LATE_RETRY) {
				for (const [id, { el, next }] of this.early) {
					// Still there and the next layer didn't open: the click came before the page listened for it.
					const nextEl = next && resolve(next);
					if (isVisible(el) && !(nextEl && isVisible(nextEl))) el.click();
				}
				this.early.clear();
			}
			for (const rule of this.rules) {
				if (this.done.has(rule.id)) continue;
				const at = this.progress.get(rule.id);
				if (at) {
					this.nextStep(rule, at, now);
					continue;
				}
				if (now > this.deadline) continue;
				if (!hostMatches(rule.host, HOST) && !anchorPresent(rule)) continue;
				const el = resolve(rule);
				if (!el || !isVisible(el)) continue;
				if (!this.safe(rule, el, false)) continue;
				const early = clickEarly(el);
				if (early) this.early.set(rule.id, { el: early, next: rule.next?.[0] });
				if (rule.next?.length) this.progress.set(rule.id, { i: 0, until: now + STEP_TIMEOUT });
				else this.finish(rule);
			}
			if (this.done.size === this.rules.length && !this.early.size) this.stop();
			else setTimeout(() => this.schedule(), 500); // also catch banners that appear without DOM mutations (e.g. CSS transitions)
		},
		nextStep(rule, at, now) {
			if (now > at.until) {
				// The next layer never appeared: stop here rather than click something else later.
				this.progress.delete(rule.id);
				this.done.add(rule.id);
				return;
			}
			const step = rule.next[at.i];
			const toggle = typeof step.checked === 'boolean';
			const el = resolve(step);
			if (!el || !(toggle ? isToggleVisible(el) : isVisible(el))) return;
			if (!this.safe(rule, el, toggle)) return;
			// A switch is clicked only when it isn't in the taught state yet, so replaying never turns it back on.
			if (toggle) {
				if (toggleState(el) !== step.checked) el.click(); // a native switch doesn't need the page's handlers
			} else {
				const early = clickEarly(el);
				if (early) this.early.set(rule.id, { el: early, next: rule.next[at.i + 1] });
			}
			at.i++;
			at.until = now + STEP_TIMEOUT;
			if (at.i === rule.next.length) {
				this.progress.delete(rule.id);
				this.finish(rule);
			}
		},
		/**
		 * Whether a rule may click `el`. Never anything destructive; a shared rule (from strangers) only a consent button.
		 * A refused rule stops here for this page.
		 */
		safe(rule, el, toggle) {
			const reason = unsafeReason(el) || (rule.id.startsWith('s:') && !consentLike(el, toggle) ? 'not a consent-banner button' : '');
			if (!reason) return true;
			this.progress.delete(rule.id);
			this.done.add(rule.id);
			send({ type: 'cc:unsafe', id: rule.id, reason });
			return false;
		},
		finish(rule) {
			this.done.add(rule.id);
			send({ type: 'cc:hit', id: rule.id, action: rule.action });
		},
	};

	send({ type: 'cc:state', host: HOST }).then((state) => {
		if (!state || state.error) return;
		if (state.armed) picker.arm(state.steps);
		replay.start(state.rules);
	});
}
