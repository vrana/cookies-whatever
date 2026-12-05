import AutoConsent from '@duckduckgo/autoconsent';
import { anchorPresent, clickableFrom, describe, isVisible, resolve } from './selector.js';
import { hostMatches } from './rules.js';
import { attrsOf, guessAction } from './action.js';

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
	return chrome.runtime.sendMessage(msg).catch(() => null);
}

function main() {
	const HOST = frameHost();
	const consent = new AutoConsent(send);

	chrome.runtime.onMessage.addListener((msg) => {
		if (msg.type === 'cc:arm') picker.arm();
		else if (msg.type === 'cc:saved') showSavedBar(msg);
		else if (msg.type === 'cc:disarm') picker.disarm();
		else if (!msg.type?.startsWith('cc:')) consent.receiveMessageCallback(msg);
		return false;
	});

	// ---------- picker ----------

	const picker = {
		armed: false,
		box: null,
		label: null,
		arm() {
			if (this.armed) return;
			const root = document.documentElement;
			if (!root) return addEventListener('DOMContentLoaded', () => this.arm(), { once: true });
			this.armed = true;
			this.box = document.createElement('div');
			this.box.style.cssText =
				'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #d97706;background:rgba(217,119,6,.15);border-radius:3px;display:none;box-sizing:border-box';
			root.appendChild(this.box);
			if (window === window.top) {
				this.label = document.createElement('div');
				this.label.textContent = 'Click the cookie-banner button to remember it · Esc cancels';
				this.label.style.cssText =
					'position:fixed;z-index:2147483647;pointer-events:none;top:8px;left:50%;transform:translateX(-50%);background:#d97706;color:#fff;font:600 13px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.3)';
				root.appendChild(this.label);
			}
			addEventListener('mousemove', this.onMove, true);
			addEventListener('click', this.onClick, true);
			addEventListener('keydown', this.onKey, true);
		},
		disarm() {
			if (!this.armed) return;
			this.armed = false;
			this.box?.remove();
			this.label?.remove();
			this.box = this.label = null;
			removeEventListener('mousemove', picker.onMove, true);
			removeEventListener('click', picker.onClick, true);
			removeEventListener('keydown', picker.onKey, true);
		},
		onMove(e) {
			const el = clickableFrom(e.composedPath()[0]);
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
			// Describe synchronously, before the page's own handler removes the banner. The click is not prevented.
			const el = clickableFrom(e.composedPath()[0]);
			const rule = describe(el);
			if (rule) rule.action = guessAction(rule.text, attrsOf(el));
			picker.disarm();
			send(rule ? { type: 'cc:picked', host: HOST, rule } : { type: 'cc:cancel' });
		},
		onKey(e) {
			if (e.key === 'Escape') {
				picker.disarm();
				send({ type: 'cc:cancel' });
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
		</style><div class="bar"><span class="msg"></span><button data-a="reject">Reject</button><button data-a="accept">Accept</button><button class="x" title="Close">×</button></div>`;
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

	const replay = {
		rules: [],
		done: new Set(),
		observer: null,
		deadline: Infinity,
		pending: false,
		start(rules) {
			this.rules = rules;
			if (!rules.length) return;
			const setDeadline = () => (this.deadline = Date.now() + 20000);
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
			if (Date.now() > this.deadline) return this.stop();
			if (picker.armed) return;
			for (const rule of this.rules) {
				if (this.done.has(rule.id)) continue;
				if (!hostMatches(rule.host, HOST) && !anchorPresent(rule)) continue;
				const el = resolve(rule);
				if (!el || !isVisible(el)) continue;
				this.done.add(rule.id);
				el.click();
				send({ type: 'cc:hit', id: rule.id, action: rule.action });
			}
			if (this.done.size === this.rules.length) this.stop();
			else setTimeout(() => this.schedule(), 500); // also catch banners that appear without DOM mutations (e.g. CSS transitions)
		},
	};

	send({ type: 'cc:state', host: HOST }).then((state) => {
		if (!state || state.error) return;
		if (state.armed) picker.arm();
		replay.start(state.rules);
	});
}
