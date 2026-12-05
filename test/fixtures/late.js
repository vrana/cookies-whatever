// Bound only once this (slow) script runs; clicks on the banner before that do nothing.
document.addEventListener('click', (e) => {
	const notice = document.getElementById('notice');
	if (e.target.id === 'settings') {
		document.getElementById('custom').style.display = 'block';
		e.target.style.opacity = '0';
	} else if (e.target.id === 'reject' || e.target.id === 'accept') {
		document.body.dataset.choice = e.target.id;
		notice.remove();
	}
});
