// Reports about the DuckDuckGo autoconsent fallback go to its own issue tracker: we don't maintain its rules.

const ISSUES = 'https://github.com/duckduckgo/autoconsent/issues/new';

/**
 * A prefilled new-issue link for the autoconsent repository. The user reviews and submits it on GitHub.
 * Only the site's host is put in, not the page address (it may carry tokens).
 * `done` is the page's last click from `done:<tabId>`: `by: 'autoconsent'` with `cmp` and `cosmetic`, or nothing
 * when autoconsent missed the banner.
 */
export function autoconsentIssueUrl(host, done, { version = '', browser = '' } = {}) {
	const clicked = done?.by === 'autoconsent';
	const title = clicked ? `${host}: wrong action by ${done.cmp || 'autoconsent'}` : `${host}: cookie popup not handled`;
	const body = [
		`Site: https://${host}/`,
		clicked
			? `Rule: ${done.cmp || '(unknown)'}${done.cosmetic ? ' (cosmetic: hid the popup)' : ''}\nAction: ${done.action || '(none)'}`
			: 'The cookie popup was not handled.',
		'',
		'What went wrong:',
		'',
		'',
		`Reported from the Cookies Whatever extension${version ? ' ' + version : ''}, which uses autoconsent as a fallback.`,
		...(browser ? [`Browser: ${browser}`] : []),
	].join('\n');
	return `${ISSUES}?${new URLSearchParams({ title, body })}`;
}
