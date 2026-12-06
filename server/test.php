<?php
declare(strict_types=1);

// CLI test of the server logic against a real MariaDB/MySQL test database.
//   php server/test.php
// Uses the credentials in server/config.php (or CW_DB_* environment variables) on the database test_db_name,
// default db_name + '_test', created if missing. The name must end with _test: all tables are dropped and recreated.

if (PHP_SAPI !== 'cli') {
	exit;
}
putenv('CW_TEST=1'); // config.php's credentials, the test database
require __DIR__ . '/lib.php';

$c = config();
$name = $c['db_name'];
if (!str_ends_with($name, '_test') || !preg_match('~^\w+$~', $name)) {
	fwrite(STDERR, "Refusing to run against '$name': the test database name must end with _test.\n");
	exit(2);
}
// Create the test database on first run.
(new PDO("mysql:host=$c[db_host];charset=utf8mb4", $c['db_user'], $c['db_pass'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]))
	->exec("CREATE DATABASE IF NOT EXISTS `$name` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");

resetDb();

$failures = 0;
function check(string $name, callable $fn): void {
	global $failures;
	try {
		$fn();
		echo "ok   $name\n";
	} catch (Throwable $e) {
		$failures++;
		echo "FAIL $name\n     " . $e->getMessage() . ' (' . basename($e->getFile()) . ':' . $e->getLine() . ")\n";
	}
}
function eq(mixed $expected, mixed $actual, string $what = ''): void {
	if ($expected !== $actual) {
		throw new Exception("$what: expected " . var_export($expected, true) . ', got ' . var_export($actual, true));
	}
}
function throwsApi(callable $fn, string $what): void {
	try {
		$fn();
	} catch (ApiError) {
		return;
	}
	throw new Exception("$what: expected ApiError");
}
function resetDb(): void {
	q('SET FOREIGN_KEY_CHECKS = 0');
	foreach (['reports', 'votes', 'rules', 'users', 'rate'] as $t) {
		q("DROP TABLE IF EXISTS $t");
	}
	q('SET FOREIGN_KEY_CHECKS = 1');
	foreach (array_filter(array_map('trim', explode(';', preg_replace('~--\s.*$~m', '', file_get_contents(__DIR__ . '/schema.sql'))))) as $sql) {
		q($sql);
	}
}
function uid(int $n): string {
	return str_pad(dechex($n), 32, '0', STR_PAD_LEFT);
}
function byKey(string $key): ?array {
	foreach (exportRules() as $r) {
		if ($r['key'] === $key) {
			return $r;
		}
	}
	return null;
}

$widget = ['host' => 'widget.test', 'container' => '#cookie-consent', 'hosts' => [], 'selector' => 'div.actions > button:nth-of-type(3)', 'text' => 'Reject all', 'generic' => true, 'action' => 'reject'];
$ip = ipHash('192.0.2.1');

check('rule key matches the JS implementation (src/share.js)', function () {
	eq('a5648ca56d370dc07ea22a61c79eb2a452200d6086c99f008f6d96453f7771de', ruleKey('widget.test', '#cookie-consent', [], 'div.actions > button:nth-of-type(3)', 'ignored'), 'plain');
	eq('1b009604d1dbf6a5fec1d6ce4b2e9bd356889eaada6603361d0edde7a12656c6', ruleKey('shop.test', null, ['#usercentrics-root'], null, "Přijmout vše \u{2028} \"/\\ </x>\t\u{1}"), 'unicode');
	$r = normalizeRule(['host' => 'layered.test', 'container' => '#notice', 'hosts' => [], 'selector' => 'button.settings', 'text' => 'Cookie settings', 'next' => [
		['container' => '#notice', 'hosts' => [], 'selector' => 'input#analytics', 'text' => 'Analytics', 'checked' => false],
		['container' => null, 'hosts' => ['#x'], 'selector' => null, 'text' => 'Uložit výběr'],
	]]);
	eq('abf6ce2a971f612bbeb9fb1db29159c576101eda38d012f78f8c7f4cfceb731b', ruleKey($r['host'], $r['container'], $r['hosts'], $r['selector'], $r['text'], $r['next']), 'multi-step');
	eq('a80ac34e7fba8c1729894d7a7a46ef447f323c0e94b92c3406905074a372ea42', ruleKey($r['host'], $r['container'], $r['hosts'], $r['selector'], $r['text']), 'first step alone');
});

check('validation', function () use ($widget, $ip) {
	throwsApi(fn() => checkUserId('XYZ'), 'bad user');
	throwsApi(fn() => vote(uid(1), ['host' => 'bad host!'] + $widget, $ip), 'bad host');
	throwsApi(fn() => vote(uid(1), ['selector' => null, 'text' => ''] + $widget, $ip), 'no selector or text');
	throwsApi(fn() => vote(uid(1), ['hosts' => ['a', 'b', 'c', 'd', 'e', 'f']] + $widget, $ip), 'too many hosts');
	throwsApi(fn() => vote(uid(1), ['selector' => str_repeat('a', 1001)] + $widget, $ip), 'long selector');
	throwsApi(fn() => vote(uid(1), ['action' => 'click'] + $widget, $ip), 'bad action');
	eq('example.com', normalizeRule(['host' => 'WWW.Example.com'] + $widget)['host'], 'host normalized');
	eq('', normalizeRule(['action' => null] + $widget)['action'], 'missing action');
});

check('no rules for public suffixes, IPs, intranets or destructive buttons', function () use ($widget, $ip) {
	foreach (['com', 'co.uk', 'github.io', 'blogspot.com', 'foo.kawasaki.jp', 'xn--p1ai', 'localhost', '10.0.0.1', 'nas.local'] as $host) {
		throwsApi(fn() => normalizeRule(['host' => $host] + $widget), $host);
	}
	foreach (['example.co.uk', 'foo.github.io', 'city.kawasaki.jp', 'example.xn--p1ai'] as $host) {
		eq($host, normalizeRule(['host' => $host] + $widget)['host'], $host);
	}
	throwsApi(fn() => normalizeRule(['text' => 'Drop'] + $widget), 'text Drop');
	throwsApi(fn() => normalizeRule(['text' => 'Smazat'] + $widget), 'text Smazat');
	throwsApi(fn() => normalizeRule(['selector' => 'input[name="drop"]', 'text' => 'Reject all'] + $widget), 'selector of Drop');
	throwsApi(fn() => normalizeRule(['next' => [['selector' => 'a[href="/logout"]', 'text' => 'Reject all']]] + $widget), 'a later step');
	eq('Zamítnout vše', normalizeRule(['text' => 'Zamítnout vše', 'selector' => 'button.dropdown-reject'] + $widget)['text'], 'consent words pass');
	// Rules stored before these checks are not exported.
	$suffix = vote(uid(60), ['host' => 'suffix.test'] + $widget, $ip);
	$drop = vote(uid(60), ['host' => 'drop.test'] + $widget, $ip);
	q('UPDATE rules SET host = ? WHERE rule_key = ?', ['co.uk', $suffix]);
	q('UPDATE rules SET selector = ? WHERE rule_key = ?', ['input[name="drop"]', $drop]);
	eq(null, byKey($suffix), 'stored public suffix');
	eq(null, byKey($drop), 'stored Drop');
	unvote(uid(60), $suffix, $ip);
	unvote(uid(60), $drop, $ip);
});

check('generic flag requires a consent-like anchor and a selector', function () use ($widget) {
	eq(true, normalizeRule($widget)['generic'], 'cookie container');
	eq(false, normalizeRule(['container' => 'div.modal'] + $widget)['generic'], 'non-consent container');
	eq(true, normalizeRule(['container' => null, 'hosts' => ['#usercentrics-root']] + $widget)['generic'], 'shadow host anchor');
	eq(false, normalizeRule(['selector' => null] + $widget)['generic'], 'text-only rule');
	eq(['eligible' => true, 'generic' => false], array_intersect_key(normalizeRule(['generic' => false] + $widget), ['eligible' => 1, 'generic' => 1]), 'user opted out');
});

check('votes are distinct users; re-voting does not double count', function () use ($widget, $ip) {
	$key = vote(uid(1), $widget, $ip);
	eq($key, vote(uid(1), $widget, $ip), 'same key');
	eq(1, byKey($key)['votes'], 'one user');
	vote(uid(2), ['text' => 'Odmítnout vše'] + $widget, $ip);
	vote(uid(3), ['text' => 'Odmítnout vše'] + $widget, $ip);
	$r = byKey($key);
	eq(3, $r['votes'], 'three users');
	eq([3, 0, 'reject'], [$r['reject'], $r['accept'], $r['action']], 'action counts');
	eq('Odmítnout vše', $r['text'], 'most common text');
	eq(true, $r['generic'], 'generic');
	eq('widget.test', $r['host'], 'host');
	eq([], $r['hosts'], 'hosts decoded');
});

check('genericVotes add up across hosts with the same banner', function () use ($widget, $ip) {
	$other = vote(uid(4), ['host' => 'other.test'] + $widget, $ip);
	$r = byKey($other);
	eq(1, $r['votes'], 'votes on other.test');
	eq(4, $r['genericVotes'], 'generic votes across hosts');
	$plain = vote(uid(4), ['host' => 'plain.test', 'container' => 'div.bar', 'generic' => true] + $widget, $ip);
	eq(false, byKey($plain)['generic'], 'non-consent anchor never generic');
	eq(false, array_key_exists('genericVotes', byKey($plain)), 'no genericVotes on non-generic');
});

check('action is the majority; re-voting changes it; ties give no action', function () use ($widget) {
	$ip = ipHash('192.0.2.2');
	$key = vote(uid(6), ['host' => 'act.test', 'action' => 'accept'] + $widget, $ip);
	vote(uid(7), ['host' => 'act.test', 'action' => 'reject'] + $widget, $ip);
	eq('', byKey($key)['action'], 'tie');
	vote(uid(8), ['host' => 'act.test', 'action' => 'accept'] + $widget, $ip);
	eq(['accept', 2, 1], [byKey($key)['action'], byKey($key)['accept'], byKey($key)['reject']], 'majority');
	vote(uid(8), ['host' => 'act.test', 'action' => 'reject'] + $widget, $ip);
	eq(['reject', 3], [byKey($key)['action'], byKey($key)['votes']], 'user changed their classification');
	foreach ([6, 7, 8] as $u) {
		unvote(uid($u), $key, $ip);
	}
});

check('generic is voted: at least half of the voters must want it', function () use ($widget) {
	$ip = ipHash('192.0.2.3');
	$key = vote(uid(9), ['host' => 'gen.test'] + $widget, $ip);
	vote(uid(10), ['host' => 'gen.test', 'generic' => false] + $widget, $ip);
	eq(true, byKey($key)['generic'], '1 of 2');
	vote(uid(11), ['host' => 'gen.test', 'generic' => false] + $widget, $ip);
	eq(false, byKey($key)['generic'], '1 of 3');
	eq(false, array_key_exists('genericVotes', byKey($key)), 'no genericVotes');
	// widget.test 1–3, other.test 4 and uid 9 here want it generic; 10 and 11 do not.
	eq(5, byKey(ruleKey('other.test', '#cookie-consent', [], $widget['selector'], ''))['genericVotes'], 'only opted-in votes count');
	foreach ([9, 10, 11] as $u) {
		unvote(uid($u), $key, $ip);
	}
});

check('multi-step rules: further steps are part of the key and exported', function () use ($widget) {
	$ip = ipHash('192.0.2.4');
	$steps = ['selector' => 'button.settings', 'text' => 'Cookie settings', 'next' => [
		['container' => '#cookie-consent', 'hosts' => [], 'selector' => 'input#analytics', 'text' => 'Analytics', 'checked' => false],
		['container' => '#cookie-consent', 'hosts' => [], 'selector' => 'button.save', 'text' => 'Save'],
	]] + $widget;
	throwsApi(fn() => vote(uid(1), ['next' => 'x'] + $steps, $ip), 'next not a list');
	throwsApi(fn() => vote(uid(1), ['next' => array_fill(0, 6, $steps['next'][1])] + $steps, $ip), 'too many steps');
	throwsApi(fn() => vote(uid(1), ['next' => [['checked' => 'no'] + $steps['next'][0]]] + $steps, $ip), 'bad checked');
	$key = vote(uid(40), $steps, $ip);
	vote(uid(41), $steps, $ip);
	$oneStep = vote(uid(42), ['next' => []] + $steps, $ip);
	eq(true, $key !== $oneStep, 'different keys');
	$r = byKey($key);
	eq(2, $r['votes'], 'votes');
	eq([
		['container' => '#cookie-consent', 'hosts' => [], 'selector' => 'input#analytics', 'text' => 'Analytics', 'checked' => false],
		['container' => '#cookie-consent', 'hosts' => [], 'selector' => 'button.save', 'text' => 'Save', 'checked' => null],
	], $r['next'], 'steps exported');
	eq(2, $r['genericVotes'], 'generic votes count only the same steps');
	eq(false, isset(byKey($oneStep)['next']), 'one-step rule has no next');
	foreach ([40, 41, 42] as $u) {
		unvote(uid($u), $u === 42 ? $oneStep : $key, $ip);
	}
});

check('unvote removes the vote; rules without votes disappear', function () use ($widget, $ip) {
	$key = vote(uid(5), ['host' => 'solo.test'] + $widget, $ip);
	eq(1, byKey($key)['votes'], 'before');
	unvote(uid(5), $key, $ip);
	eq(null, byKey($key), 'after');
	throwsApi(fn() => unvote(uid(5), 'nope', $ip), 'bad key');
});

check('blocking a rule hides it', function () use ($widget) {
	$key = ruleKey('widget.test', '#cookie-consent', [], $widget['selector'], '');
	q('UPDATE rules SET blocked = 1 WHERE rule_key = ?', [$key]);
	eq(null, byKey($key), 'blocked rule');
	eq(1, byKey(ruleKey('other.test', '#cookie-consent', [], $widget['selector'], ''))['genericVotes'], 'blocked rule no longer counts for generic');
	q('UPDATE rules SET blocked = 0 WHERE rule_key = ?', [$key]);
	eq(3, byKey($key)['votes'], 'unblocked');
});

check('blocking a user ignores all their votes', function () use ($widget) {
	q('UPDATE users SET blocked = 1 WHERE id = ?', [uid(4)]);
	eq(null, byKey(ruleKey('other.test', '#cookie-consent', [], $widget['selector'], '')), 'only voter blocked');
	eq(3, byKey(ruleKey('widget.test', '#cookie-consent', [], $widget['selector'], ''))['genericVotes'], 'generic count without blocked user');
	q('UPDATE users SET blocked = 0 WHERE id = ?', [uid(4)]);
});

check('reports: validation, one per user, hidden at REPORTS_TO_HIDE, dismissing brings it back', function () use ($widget, $ip) {
	$key = vote(uid(50), ['host' => 'reported.test'] + $widget, $ip);
	$rip = ipHash('203.0.113.9'); // reporters are new users: keep them off the voters' per-IP limit
	throwsApi(fn() => report(uid(51), 'nope', 'wrong', $rip), 'bad key');
	throwsApi(fn() => report(uid(51), $key, 'bogus', $rip), 'bad reason');
	try {
		report(uid(51), str_repeat('0', 64), 'wrong', $rip);
		throw new Exception('unknown rule: expected ApiError');
	} catch (ApiError $e) {
		eq(404, $e->getCode(), 'unknown rule');
	}
	$id = (int) q('SELECT id FROM rules WHERE rule_key = ?', [$key])->fetchColumn();
	eq($id, report(uid(51), $key, 'accepted', $rip), 'first report of the day: mail');
	eq(null, report(uid(52), $key, 'wrong', $rip), 'second report: no mail');
	eq(null, report(uid(51), $key, 'wrong', $rip), 'reporting again');
	eq(['wrong' => 2], openReports($id), 'reporting again replaces the reason, not counted twice');
	eq(1, byKey($key)['votes'] ?? null, 'two reports do not hide');
	report(uid(53), $key, 'broke', $rip);
	eq(null, byKey($key), 'hidden at ' . REPORTS_TO_HIDE);
	q('UPDATE users SET blocked = 1 WHERE id = ?', [uid(53)]);
	eq(1, byKey($key)['votes'] ?? null, "a blocked user's report does not count");
	q('UPDATE users SET blocked = 0 WHERE id = ?', [uid(53)]);
	eq(null, byKey($key), 'hidden again');
	q('UPDATE reports SET dismissed = 1 WHERE rule_id = ?', [$id]); // admin: dismiss_reports
	eq(1, byKey($key)['votes'] ?? null, 'back after dismissing');
	eq([], openReports($id), 'no open reports');
	eq($id, report(uid(54), $key, 'wrong', $rip), 'a report after dismissing is news: mail again');
	eq(['wrong' => 1], openReports($id), 'a new report is open again');
});

check('rate limits', function () use ($widget) {
	$ip = ipHash('198.51.100.7');
	for ($i = 0; $i < LIMIT_NEW_USERS_PER_IP; $i++) {
		vote(uid(1000 + $i), $widget, $ip);
	}
	throwsApi(fn() => vote(uid(2000), $widget, $ip), 'new users per IP');
	vote(uid(1000), ['host' => 'again.test'] + $widget, $ip); // existing user from the same IP is fine
	eq(LIMIT_NEW_USERS_PER_IP, (int) q('SELECT n FROM rate WHERE ip_hash = ? AND kind = ?', [$ip, 'user'])->fetchColumn(), 'counter');
	$ip2 = ipHash('198.51.100.8');
	for ($i = 0; $i < LIMIT_VOTES_PER_USER; $i++) {
		vote(uid(3000), ['host' => "h$i.test"] + $widget, $ip2);
	}
	throwsApi(fn() => vote(uid(3000), ['host' => 'over.test'] + $widget, $ip2), 'votes per user per day');
	eq(false, (bool) q('SELECT 1 FROM rate WHERE ip_hash LIKE ?', ['198.%'])->fetchColumn(), 'no raw IPs stored');
});

resetDb(); // leave an empty schema for the e2e test
echo $failures ? "\n$failures test(s) failed\n" : "\nAll server tests passed\n";
exit($failures ? 1 : 0);
