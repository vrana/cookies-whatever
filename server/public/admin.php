<?php
declare(strict_types=1);

// Admin for shared rules: block single rules or all votes of a user, dismiss reports of rules that are fine.

require __DIR__ . '/../lib.php';

$https = ($_SERVER['HTTPS'] ?? '') !== '' && $_SERVER['HTTPS'] !== 'off';
session_set_cookie_params(['httponly' => true, 'samesite' => 'Strict', 'secure' => $https, 'path' => dirname($_SERVER['SCRIPT_NAME'])]);
session_name('cw_admin');
session_start();
header('X-Frame-Options: DENY');
header("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");

$self = basename($_SERVER['SCRIPT_NAME']);
$error = '';

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
	// CSRF protection: browsers always send Sec-Fetch-Site; only accept requests from this origin.
	if (($_SERVER['HTTP_SEC_FETCH_SITE'] ?? '') !== 'same-origin') {
		http_response_code(403);
		exit('Cross-site request refused.');
	}
	$back = $_POST['back'] ?? '';
	$back = is_string($back) && preg_match('~^\?[\w=&%.+-]*$~', $back) ? $back : '';
	if (isset($_POST['password'])) {
		$hash = config()['admin_password_hash'];
		if ($hash !== '' && password_verify((string) $_POST['password'], $hash)) {
			session_regenerate_id(true);
			$_SESSION['admin'] = true;
		} else {
			sleep(1);
			$error = 'Wrong password.';
		}
	} elseif (!empty($_SESSION['admin'])) {
		$id = (string) ($_POST['id'] ?? '');
		match ($_POST['action'] ?? '') {
			'block_rule' => q('UPDATE rules SET blocked = 1 WHERE id = ?', [$id]),
			'unblock_rule' => q('UPDATE rules SET blocked = 0 WHERE id = ?', [$id]),
			'block_user' => q('UPDATE users SET blocked = 1 WHERE id = ?', [$id]),
			'unblock_user' => q('UPDATE users SET blocked = 0 WHERE id = ?', [$id]),
			'dismiss_reports' => q('UPDATE reports SET dismissed = 1 WHERE rule_id = ?', [$id]),
			'note_user' => q('UPDATE users SET note = ? WHERE id = ?', [mb_substr((string) ($_POST['note'] ?? ''), 0, 255), $id]),
			'logout' => session_destroy(),
			default => null,
		};
	}
	if ($error === '') {
		header("Location: $self$back", true, 303);
		exit;
	}
}

/** A POST button carrying the current query string back. */
function button(string $action, string $id, string $label): string {
	$back = ($_SERVER['QUERY_STRING'] ?? '') !== '' ? '?' . $_SERVER['QUERY_STRING'] : '';
	return '<form method="post"><input type="hidden" name="action" value="' . h($action) . '"><input type="hidden" name="id" value="' . h($id) . '">'
		. '<input type="hidden" name="back" value="' . h($back) . '"><button>' . h($label) . '</button></form>';
}

?><!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>Cookies Whatever – admin</title>
<link rel="icon" href="favicon.ico">
<style>
	:root { color-scheme: light dark; font: 14px/1.45 system-ui, sans-serif; }
	body { margin: 20px; }
	table { border-collapse: collapse; width: 100%; }
	th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #8883; vertical-align: top; }
	code { font-size: 12px; word-break: break-all; }
	form { display: inline; }
	.blocked { opacity: .45; }
	.blocked-user { text-decoration: line-through; }
	.bar { display: flex; gap: 12px; align-items: center; margin-bottom: 12px; }
	.panel { border: 1px solid #8885; border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; }
	.err { color: #dc2626; }
	.visit { text-decoration: none; padding: 0 3px; }
</style>
</head>
<body>
<?php if (empty($_SESSION['admin'])) { ?>
	<h1>Cookies Whatever admin</h1>
	<?php if ($error) echo '<p class="err">' . h($error) . '</p>'; ?>
	<form method="post"><label>Password: <input type="password" name="password" autofocus></label> <button>Log in</button></form>
</body></html>
<?php exit; }

$host = trim((string) ($_GET['host'] ?? ''));
$user = trim((string) ($_GET['user'] ?? ''));
$onlyBlocked = !empty($_GET['blocked']);
$onlyReported = !empty($_GET['reported']);
$ruleId = (int) ($_GET['id'] ?? 0);

$where = [];
$params = [];
if ($host !== '') {
	$where[] = 'r.host LIKE ?';
	$params[] = '%' . $host . '%';
}
if ($user !== '') {
	$where[] = 'r.id IN (SELECT rule_id FROM votes WHERE user_id = ?)';
	$params[] = $user;
}
if ($onlyBlocked) {
	$where[] = 'r.blocked = 1';
}
// Open reports of non-blocked users, per rule and reason.
$openReports = 'SELECT p.rule_id, p.reason, COUNT(*) AS n FROM reports p JOIN users pu ON pu.id = p.user_id AND pu.blocked = 0
	WHERE p.dismissed = 0 GROUP BY p.rule_id, p.reason';
if ($onlyReported) {
	$where[] = 'r.blocked = 0 AND r.id IN (SELECT rule_id FROM (' . $openReports . ') o)';
}
if ($ruleId) {
	$where[] = 'r.id = ?';
	$params[] = $ruleId;
}
$rules = q('SELECT r.id, r.host, r.container, r.hosts, r.selector, r.next, r.generic, r.blocked, r.created,
		COALESCE(SUM(uu.blocked = 0), 0) AS votes, COUNT(v.user_id) AS all_votes,
		COALESCE(SUM(uu.blocked = 0 AND v.action = \'accept\'), 0) AS accept, COALESCE(SUM(uu.blocked = 0 AND v.action = \'reject\'), 0) AS reject,
		COALESCE(SUM(uu.blocked = 0 AND v.generic = 1), 0) AS generic_votes,
		GROUP_CONCAT(CONCAT(v.user_id, \':\', uu.blocked) ORDER BY v.created SEPARATOR \',\') AS voters,
		(SELECT text FROM votes WHERE rule_id = r.id GROUP BY text ORDER BY COUNT(*) DESC LIMIT 1) AS text
	FROM rules r
	LEFT JOIN votes v ON v.rule_id = r.id
	LEFT JOIN users uu ON uu.id = v.user_id
	' . ($where ? 'WHERE ' . implode(' AND ', $where) : '') . '
	GROUP BY r.id
	ORDER BY r.id DESC
	LIMIT 500', $params)->fetchAll();
$reports = [];
foreach (q($openReports) as $row) {
	$reports[$row['rule_id']][$row['reason']] = (int) $row['n'];
}
$stats = q('SELECT (SELECT COUNT(*) FROM rules) AS rules, (SELECT COUNT(*) FROM rules WHERE blocked = 1) AS blocked_rules,
	(SELECT COUNT(DISTINCT p.rule_id) FROM reports p JOIN rules pr ON pr.id = p.rule_id AND pr.blocked = 0 JOIN users pu ON pu.id = p.user_id AND pu.blocked = 0 WHERE p.dismissed = 0) AS reported,
	(SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM users WHERE blocked = 1) AS blocked_users')->fetch();
?>
<div class="bar">
	<h1 style="margin:0">Cookies Whatever admin</h1>
	<span><?= (int) $stats['rules'] ?> rules (<?= (int) $stats['blocked_rules'] ?> blocked), <?= (int) $stats['users'] ?> users (<?= (int) $stats['blocked_users'] ?> blocked), <a href="?reported=1"><?= (int) $stats['reported'] ?> reported</a></span>
	<?= button('logout', '', 'Log out') ?>
</div>
<form method="get" class="bar">
	<input name="host" value="<?= h($host) ?>" placeholder="host contains…">
	<input name="user" value="<?= h($user) ?>" placeholder="user id" size="34">
	<label><input type="checkbox" name="blocked" value="1"<?= $onlyBlocked ? ' checked' : '' ?>> only blocked</label>
	<label><input type="checkbox" name="reported" value="1"<?= $onlyReported ? ' checked' : '' ?>> only reported</label>
	<button>Filter</button> <a href="<?= h($self) ?>">reset</a>
</form>
<?php
if ($user !== '') {
	$u = q('SELECT u.*, (SELECT COUNT(*) FROM votes WHERE user_id = u.id) AS votes FROM users u WHERE u.id = ?', [$user])->fetch();
	echo '<div class="panel">';
	if (!$u) {
		echo 'Unknown user.';
	} else {
		echo 'User <code>' . h($u['id']) . '</code>, since ' . h($u['created']) . ', ' . (int) $u['votes'] . ' votes, '
			. ($u['blocked'] ? '<b>blocked</b> ' . button('unblock_user', $u['id'], 'Unblock user') : button('block_user', $u['id'], 'Block user (ignore all their votes)'));
		$back = '?' . ($_SERVER['QUERY_STRING'] ?? '');
		echo ' <form method="post"><input type="hidden" name="action" value="note_user"><input type="hidden" name="id" value="' . h($u['id']) . '">'
			. '<input type="hidden" name="back" value="' . h($back) . '"><input name="note" value="' . h($u['note']) . '" placeholder="note" size="40"> <button>Save note</button></form>';
	}
	echo '</div>';
}
?>
<table>
	<thead><tr><th>#</th><th>Host</th><th>Container</th><th>Selector</th><th>Text</th><th title="Accept / reject votes">Action</th><th title="Voters wanting it on other sites (only for consent-like containers)">Generic</th><th>Votes</th><th>Voters</th><th title="Open reports from users; <?= REPORTS_TO_HIDE ?> or more hide the rule until you block it or dismiss them">Reports</th><th>Created</th><th></th></tr></thead>
	<tbody>
	<?php foreach ($rules as $r) {
		$shadow = json_decode($r['hosts'], true) ?: [];
		$next = $r['next'] !== null ? json_decode($r['next'], true) : [];
		$voters = [];
		foreach (array_filter(explode(',', (string) $r['voters'])) as $pair) {
			[$id, $blocked] = explode(':', $pair);
			$voters[] = '<a href="?user=' . h($id) . '"' . ($blocked ? ' class="blocked-user" title="blocked"' : '') . '><code>' . h(substr($id, 0, 8)) . '</code></a>';
		}
		?>
		<tr class="<?= $r['blocked'] ? 'blocked' : '' ?>">
			<td><?= (int) $r['id'] ?></td>
			<td><a href="?host=<?= h(urlencode($r['host'])) ?>" title="Show only this host"><?= h($r['host']) ?></a>
				<a href="https://<?= h($r['host']) ?>/" target="_blank" rel="noopener noreferrer" class="visit" title="Visit the site">↗</a></td>
			<td><code><?= h($r['container']) ?></code><?= $shadow ? '<br>shadow: <code>' . h(implode(' » ', $shadow)) . '</code>' : '' ?></td>
			<td><code><?= h($r['selector']) ?></code><?php foreach ($next as $step) { ?><br>then <code><?= h((($step['container'] ?? null) !== null && $step['container'] !== $r['container'] ? $step['container'] . ' ' : '') . ($step['selector'] ?? '')) ?></code><?php } ?></td>
			<td><?= h($r['text']) ?><?php foreach ($next as $step) { ?><br>→ <?= h($step['text'] . (($step['checked'] ?? null) === true ? ' (on)' : (($step['checked'] ?? null) === false ? ' (off)' : ''))) ?><?php } ?></td>
			<td><?= (int) $r['accept'] ? 'accept ' . (int) $r['accept'] : '' ?><?= (int) $r['accept'] && (int) $r['reject'] ? ', ' : '' ?><?= (int) $r['reject'] ? 'reject ' . (int) $r['reject'] : '' ?></td>
			<td><?= $r['generic'] ? (int) $r['generic_votes'] . ' of ' . (int) $r['votes'] : 'n/a' ?></td>
			<td><?= (int) $r['votes'] ?><?= $r['all_votes'] != $r['votes'] ? ' <small>(' . (int) $r['all_votes'] . ' incl. blocked)</small>' : '' ?></td>
			<td><?= implode(' ', $voters) ?></td>
			<td><?php
				$open = $reports[$r['id']] ?? [];
				$list = implode(', ', array_map(fn($reason, $n) => '<span title="' . h(REPORT_REASONS[$reason]) . '">' . h($reason) . " $n</span>", array_keys($open), $open));
				echo array_sum($open) >= REPORTS_TO_HIDE ? "<b>$list</b> (hidden)" : $list;
				if ($open) echo ' ' . button('dismiss_reports', (string) $r['id'], 'Dismiss');
			?></td>
			<td><?= h($r['created']) ?></td>
			<td><?= $r['blocked'] ? button('unblock_rule', (string) $r['id'], 'Unblock') : button('block_rule', (string) $r['id'], 'Block') ?></td>
		</tr>
	<?php } ?>
	<?php if (!$rules) echo '<tr><td colspan="12">No rules.</td></tr>'; ?>
	</tbody>
</table>
</body>
</html>
