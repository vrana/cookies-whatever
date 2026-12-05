// Fake CMP: shows #cookie-consent after a delay; records the choice in body[data-choice].
(function () {
	const t = document.currentScript.dataset;
	setTimeout(() => {
		const b = document.createElement('div');
		b.id = 'cookie-consent';
		b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;padding:12px;background:#eee';
		b.innerHTML = `<p>${t.msg || 'We use cookies.'}</p><div class="actions">
			<button class="btn btn-x9f3k2" data-choice="settings">${t.settings || 'Settings'}</button>
			<button class="btn btn-a8c71k" data-choice="accept">${t.accept || 'Accept all'}</button>
			<button class="btn btn-q2w7e5" data-choice="reject">${t.reject || 'Reject all'}</button></div>`;
		b.addEventListener('click', (e) => {
			const btn = e.target.closest('button');
			if (!btn) return;
			document.body.dataset.choice = btn.dataset.choice;
			b.remove();
		});
		document.body.appendChild(b);
	}, Number(t.delay || 300));
})();
