<?php
declare(strict_types=1);

// Keep in sync with BANNER_WORDS in src/selector.js.
const BANNER_WORDS = '~cookie|consent|gdpr|cmp|privacy|onetrust|didomi|cookiebot|usercentrics|quantcast|truste|trustarc|cookielaw|sourcepoint|iubenda|klaro|osano|termly|complianz|borlabs~i';

const LIMIT_WRITES_PER_IP = 500; // vote + unvote requests per IP hash per day
const LIMIT_NEW_USERS_PER_IP = 10; // new random IDs per IP hash per day
const LIMIT_VOTES_PER_USER = 200; // votes per user per day
const MAX_NEXT_STEPS = 5; // clicks after the first one in a multi-step rule
const REPORTS_TO_HIDE = 3; // open reports from distinct users that hide a rule until the admin decides
// Ids of rules hidden by open reports, waiting for the admin; takes REPORTS_TO_HIDE as its parameter.
const HIDDEN_BY_REPORTS = 'SELECT p.rule_id FROM reports p JOIN users pu ON pu.id = p.user_id AND pu.blocked = 0
	WHERE p.dismissed = 0 GROUP BY p.rule_id HAVING COUNT(*) >= ?';
// Keep in sync with REPORT_REASONS in src/share.js and the reports.reason ENUM.
const REPORT_REASONS = [
	'accepted' => 'It accepted instead of rejecting',
	'rejected' => 'It rejected instead of accepting',
	'wrong' => 'It clicked something else',
	'broke' => 'It broke the page',
];

final class ApiError extends Exception {
}

/**
 * Whether a host is a public suffix (com, co.uk, github.io…) by the Public Suffix List, ICANN and private sections.
 * A shared rule for one would apply on every site under it. Update the list with `npm run psl`.
 */
function isPublicSuffix(string $host): bool {
	static $rules;
	if ($rules === null) {
		$rules = [];
		foreach (file(__DIR__ . '/public_suffix_list.dat', FILE_IGNORE_NEW_LINES) as $line) {
			$line = trim($line);
			if ($line === '' || str_starts_with($line, '//')) {
				continue;
			}
			$rules[$line] = true;
			$ascii = function_exists('idn_to_ascii') ? idn_to_ascii(ltrim($line, '!*.')) : false;
			if ($ascii) {
				$rules[substr($line, 0, strlen($line) - strlen(ltrim($line, '!*.'))) . $ascii] = true;
			}
		}
	}
	if (!str_contains($host, '.') || isset($rules[$host])) {
		return true; // the implicit rule "*": every TLD
	}
	$parent = substr($host, strpos($host, '.') + 1);
	return isset($rules["*.$parent"]) && !isset($rules["!$host"]);
}

/** Hosts a shared rule may be for: a site, not a public suffix, an IP address or an intranet name (see isPrivateHost() in src/share.js). */
function isRuleHost(string $host): bool {
	return !preg_match('~^\d+(\.\d+){3}$|\.(local|localhost|lan|home|internal|intranet|corp|private)$~', $host) && !isPublicSuffix($host);
}

/** Patterns of buttons never to click (Drop, Delete, Log out, Pay…), shared with src/action.js: [text, selector]. */
function dangerPatterns(): array {
	static $patterns;
	if ($patterns === null) {
		$danger = json_decode(file_get_contents(__DIR__ . '/danger.json'), true, 512, JSON_THROW_ON_ERROR);
		$patterns = [
			'~(?<!\p{L})(?:' . implode('|', $danger['text']) . ')~iu',
			'~(?<![a-z])(?:' . implode('|', $danger['attr']) . ')(?![a-z])~i',
		];
	}
	return $patterns;
}

/** Whether a step clicks a destructive button, by its text or its selector's ids and attribute values (not classes: "drop-shadow"). */
function isDangerousStep(array $step): bool {
	[$text, $attr] = dangerPatterns();
	return preg_match($text, $step['text'] ?? '') || preg_match($attr, preg_replace('~\.(?:\\\\.|[\w-])+~u', '', $step['selector'] ?? ''));
}

/**
 * config.php (outside the web root) overlaid with CW_* environment variables (used by tests).
 * With CW_TEST set, the tests use config.php's credentials on the test database (test_db_name, default
 * db_name + '_test') and never send mail.
 */
function config(): array {
	static $config;
	if ($config === null) {
		$file = __DIR__ . '/config.php';
		$config = is_file($file) ? require $file : [];
		if (getenv('CW_TEST')) {
			$config['db_name'] = $config['test_db_name'] ?? ($config['db_name'] ?? 'vr_cookies') . '_test';
			$config['report_email'] = '';
		}
		foreach (['db_host' => 'CW_DB_HOST', 'db_name' => 'CW_DB_NAME', 'db_user' => 'CW_DB_USER', 'db_pass' => 'CW_DB_PASS', 'admin_password_hash' => 'CW_ADMIN_HASH', 'ip_secret' => 'CW_IP_SECRET', 'report_email' => 'CW_REPORT_EMAIL', 'admin_url' => 'CW_ADMIN_URL'] as $key => $env) {
			$value = getenv($env);
			if ($value !== false) {
				$config[$key] = $value;
			}
		}
		$config += ['db_host' => 'localhost', 'db_name' => 'vr_cookies', 'db_user' => '', 'db_pass' => '', 'admin_password_hash' => '', 'ip_secret' => '', 'report_email' => '', 'admin_url' => ''];
	}
	return $config;
}

function db(): PDO {
	static $db;
	if ($db === null) {
		$c = config();
		$db = new PDO("mysql:host=$c[db_host];dbname=$c[db_name];charset=utf8mb4", $c['db_user'], $c['db_pass'], [
			PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
			PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
			PDO::ATTR_EMULATE_PREPARES => false,
		]);
	}
	return $db;
}

function q(string $sql, array $params = []): PDOStatement {
	$stmt = db()->prepare($sql);
	$stmt->execute($params);
	return $stmt;
}

function ipHash(string $ip): string {
	return hash_hmac('sha256', $ip, config()['ip_secret'] ?: 'unset');
}

function checkUserId(mixed $user): string {
	if (!is_string($user) || !preg_match('~^[0-9a-f]{32}$~', $user)) {
		throw new ApiError('Invalid user id');
	}
	return $user;
}

function optString(mixed $value, int $max, string $field): ?string {
	if ($value === null || $value === '') {
		return null;
	}
	if (!is_string($value) || mb_strlen($value) > $max) {
		throw new ApiError("Invalid $field");
	}
	return $value;
}

/** The element part of a step: container, shadow hosts, selector and text. */
function normalizeStep(array $step): array {
	$container = optString($step['container'] ?? null, 500, 'container');
	$hosts = $step['hosts'] ?? [];
	if (!is_array($hosts) || !array_is_list($hosts) || count($hosts) > 5) {
		throw new ApiError('Invalid hosts');
	}
	foreach ($hosts as $h) {
		if (!is_string($h) || $h === '' || mb_strlen($h) > 500) {
			throw new ApiError('Invalid hosts');
		}
	}
	$selector = optString($step['selector'] ?? null, 1000, 'selector');
	$text = optString($step['text'] ?? null, 80, 'text') ?? '';
	if ($selector === null && $text === '') {
		throw new ApiError('Rule needs a selector or a text');
	}
	return ['container' => $container, 'hosts' => $hosts, 'selector' => $selector, 'text' => $text];
}

/**
 * Validate a rule from the client: its first step, its further steps (`next`), action and generic flags.
 * `generic` is dropped unless the anchor looks like a consent banner and there is a selector:
 * a generic rule applies on every site, so it must not target arbitrary elements.
 */
function normalizeRule(mixed $rule): array {
	if (!is_array($rule)) {
		throw new ApiError('Missing rule');
	}
	$host = preg_replace('~^www\.~', '', strtolower((string) ($rule['host'] ?? '')));
	if (!preg_match('~^(?=.{1,253}$)[a-z0-9_-]+(\.[a-z0-9_-]+)*$~', $host)) {
		throw new ApiError('Invalid host');
	}
	['container' => $container, 'hosts' => $hosts, 'selector' => $selector, 'text' => $text] = normalizeStep($rule);
	$next = $rule['next'] ?? [];
	if (!is_array($next) || !array_is_list($next) || count($next) > MAX_NEXT_STEPS) {
		throw new ApiError('Invalid next');
	}
	$next = array_map(function ($step) {
		if (!is_array($step)) {
			throw new ApiError('Invalid next');
		}
		$checked = $step['checked'] ?? null;
		if ($checked !== null && !is_bool($checked)) {
			throw new ApiError('Invalid checked');
		}
		return normalizeStep($step) + ['checked' => $checked];
	}, $next);
	if (!isRuleHost($host)) {
		throw new ApiError('Invalid host');
	}
	foreach ([$rule, ...$next] as $step) {
		if (isDangerousStep(normalizeStep($step))) {
			throw new ApiError('Refused: not a consent-banner button');
		}
	}
	$action = $rule['action'] ?? '';
	if (!in_array($action, ['', 'accept', 'reject'], true)) {
		throw new ApiError('Invalid action');
	}
	$anchor = $container ?? ($hosts[0] ?? '');
	$eligible = $selector !== null && (bool) preg_match(BANNER_WORDS, $anchor);
	return [
		'host' => $host,
		'container' => $container,
		'hosts' => $hosts,
		'selector' => $selector,
		'text' => $text,
		'next' => $next, // further steps after the first click, [] for a one-click rule
		'eligible' => $eligible, // may be used generically at all
		'generic' => $eligible && !empty($rule['generic']), // this user's choice
		'action' => $action,
	];
}

/**
 * Identity of a rule. Must match ruleKey() in src/share.js (JSON.stringify of the same array).
 * Further steps ($next, normalized) are appended only when present, so one-click rules keep their keys.
 */
function ruleKey(string $host, ?string $container, array $hosts, ?string $selector, string $text, array $next = []): string {
	$parts = [$host, $container ?? '', $hosts, $selector ?? '', $selector !== null ? '' : $text];
	if ($next) {
		$parts[] = array_map(fn($s) => [$s['container'] ?? '', $s['hosts'], $s['selector'] ?? '', $s['selector'] !== null ? '' : $s['text'], $s['checked']], $next);
	}
	return hash('sha256', json_encode($parts, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_THROW_ON_ERROR));
}

/** JSON of a rule's further steps for the rules.next column, or null for a one-click rule. */
function nextJson(array $next): ?string {
	return $next ? json_encode($next, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) : null;
}

/** Increment a per-IP daily counter; throws when over the limit. `$kind` is a value of the rate.kind ENUM. */
function rateLimit(string $ipHash, string $kind, int $limit): void {
	q('DELETE FROM rate WHERE day < CURDATE()');
	$n = (int) q('SELECT n FROM rate WHERE ip_hash = ? AND day = CURDATE() AND kind = ?', [$ipHash, $kind])->fetchColumn();
	if ($n >= $limit) {
		throw new ApiError('Too many requests', 429);
	}
	q('INSERT INTO rate (ip_hash, day, kind, n) VALUES (?, CURDATE(), ?, 1) ON DUPLICATE KEY UPDATE n = n + 1', [$ipHash, $kind]);
}

/** Create the user on first contact, within the per-IP limit of new IDs. */
function ensureUser(string $user, string $ipHash): void {
	if (!q('SELECT 1 FROM users WHERE id = ?', [$user])->fetchColumn()) {
		rateLimit($ipHash, 'user', LIMIT_NEW_USERS_PER_IP);
		q('INSERT IGNORE INTO users (id, created) VALUES (?, CURDATE())', [$user]);
	}
}

function checkKey(mixed $key): string {
	if (!is_string($key) || !preg_match('~^[0-9a-f]{64}$~', $key)) {
		throw new ApiError('Invalid key');
	}
	return $key;
}

function vote(string $user, mixed $rule, string $ipHash): string {
	$r = normalizeRule($rule);
	rateLimit($ipHash, 'write', LIMIT_WRITES_PER_IP);
	ensureUser($user, $ipHash);
	$today = (int) q('SELECT COUNT(*) FROM votes WHERE user_id = ? AND created = CURDATE()', [$user])->fetchColumn();
	if ($today >= LIMIT_VOTES_PER_USER) {
		throw new ApiError('Too many votes today', 429);
	}
	$key = ruleKey($r['host'], $r['container'], $r['hosts'], $r['selector'], $r['text'], $r['next']);
	// rules.generic is eligibility, which depends only on the key's parts; whether a rule is used generically is voted.
	q('INSERT IGNORE INTO rules (rule_key, host, container, hosts, selector, next, generic, created) VALUES (?, ?, ?, ?, ?, ?, ?, CURDATE())',
		[$key, $r['host'], $r['container'], json_encode($r['hosts'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $r['selector'], nextJson($r['next']), (int) $r['eligible']]);
	$ruleId = (int) q('SELECT id FROM rules WHERE rule_key = ?', [$key])->fetchColumn();
	q('INSERT INTO votes (rule_id, user_id, text, action, generic, created) VALUES (?, ?, ?, ?, ?, CURDATE())
		ON DUPLICATE KEY UPDATE text = VALUES(text), action = VALUES(action), generic = VALUES(generic)',
		[$ruleId, $user, $r['text'], $r['action'], (int) $r['generic']]);
	return $key;
}

function unvote(string $user, mixed $key, string $ipHash): void {
	checkKey($key);
	rateLimit($ipHash, 'write', LIMIT_WRITES_PER_IP);
	q('DELETE v FROM votes v JOIN rules r ON r.id = v.rule_id WHERE r.rule_key = ? AND v.user_id = ?', [$key, $user]);
}

/**
 * The user reports that a shared rule clicks the wrong thing. Reporting again replaces the reason and reopens a
 * dismissed report. Returns the rule's id when the admin should be mailed: the first open report of the rule today.
 */
function report(string $user, mixed $key, mixed $reason, string $ipHash): ?int {
	$key = checkKey($key);
	if (!is_string($reason) || !isset(REPORT_REASONS[$reason])) {
		throw new ApiError('Invalid reason');
	}
	rateLimit($ipHash, 'write', LIMIT_WRITES_PER_IP);
	$ruleId = q('SELECT id FROM rules WHERE rule_key = ?', [$key])->fetchColumn();
	if ($ruleId === false) {
		throw new ApiError('Unknown rule', 404);
	}
	ensureUser($user, $ipHash);
	$notified = (bool) q('SELECT 1 FROM reports WHERE rule_id = ? AND dismissed = 0 AND created = CURDATE()', [$ruleId])->fetchColumn();
	q('INSERT INTO reports (rule_id, user_id, reason, created) VALUES (?, ?, ?, CURDATE())
		ON DUPLICATE KEY UPDATE reason = VALUES(reason), dismissed = 0, created = VALUES(created)', [$ruleId, $user, $reason]);
	return $notified ? null : (int) $ruleId;
}

/** Open reports of a rule by reason, from non-blocked users. */
function openReports(int $ruleId): array {
	$out = [];
	foreach (q('SELECT p.reason, COUNT(*) AS n FROM reports p JOIN users u ON u.id = p.user_id AND u.blocked = 0
		WHERE p.rule_id = ? AND p.dismissed = 0 GROUP BY p.reason ORDER BY n DESC, p.reason', [$ruleId]) as $row) {
		$out[$row['reason']] = (int) $row['n'];
	}
	return $out;
}

/** Mail the admin about a reported rule, when config report_email is set. */
function mailReport(int $ruleId): void {
	$to = config()['report_email'];
	$rule = q('SELECT host, selector, next FROM rules WHERE id = ?', [$ruleId])->fetch();
	if ($to === '' || !$rule) {
		return;
	}
	$text = (string) q('SELECT text FROM votes WHERE rule_id = ? GROUP BY text ORDER BY COUNT(*) DESC, text LIMIT 1', [$ruleId])->fetchColumn();
	$votes = (int) q('SELECT COUNT(*) FROM votes WHERE rule_id = ?', [$ruleId])->fetchColumn();
	$reports = openReports($ruleId);
	$lines = ["Rule #$ruleId on $rule[host] was reported.", '', 'Button: ' . ($text !== '' ? $text : $rule['selector'])];
	foreach ($rule['next'] !== null ? json_decode($rule['next'], true) : [] as $step) {
		$lines[] = 'Then: ' . ($step['text'] !== '' ? $step['text'] : $step['selector']);
	}
	$lines[] = "Votes: $votes";
	foreach ($reports as $reason => $n) {
		$lines[] = 'Report: ' . REPORT_REASONS[$reason] . " ($n)";
	}
	if (array_sum($reports) >= REPORTS_TO_HIDE) {
		$lines[] = 'Hidden from the shared list until you block it or dismiss the reports.';
	}
	if (config()['admin_url'] !== '') {
		$lines[] = '';
		$lines[] = config()['admin_url'] . "?id=$ruleId";
	}
	// The host is validated by normalizeRule() (letters, digits, dots, dashes), so it is safe in the subject.
	mail($to, "Cookies Whatever: rule reported on $rule[host]", implode("
", $lines), ['Content-Type' => 'text/plain; charset=utf-8']);
}

/**
 * All rules with at least one vote from a non-blocked user, excluding blocked rules and rules with REPORTS_TO_HIDE open reports.
 * - `votes`: distinct users who taught this exact rule; `accept` / `reject`: how many of them classified it so.
 * - `action`: the majority classification ('' on a tie or when nobody classified it).
 * - `generic`: the rule is eligible and at least half of its voters want it used on other sites.
 * - `genericVotes` (generic rules only): distinct users who want it generic, across all eligible rules with the same
 *   anchor and selector on any host.
 */
function exportRules(): array {
	$rows = q('SELECT r.id, r.rule_key, r.host, r.container, r.hosts, r.selector, r.next, r.generic AS eligible, COUNT(*) AS votes,
			SUM(v.action = \'accept\') AS accept, SUM(v.action = \'reject\') AS reject, SUM(v.generic) AS generic_votes
		FROM rules r
		JOIN votes v ON v.rule_id = r.id
		JOIN users u ON u.id = v.user_id AND u.blocked = 0
		WHERE r.blocked = 0 AND r.id NOT IN (' . HIDDEN_BY_REPORTS . ')
		GROUP BY r.id
		ORDER BY r.id', [REPORTS_TO_HIDE])->fetchAll();
	$texts = [];
	foreach (q('SELECT v.rule_id, v.text, COUNT(*) AS n FROM votes v JOIN users u ON u.id = v.user_id AND u.blocked = 0 GROUP BY v.rule_id, v.text ORDER BY n DESC, v.text') as $row) {
		$texts[$row['rule_id']] ??= $row['text'];
	}
	$genericVotes = [];
	// A generic rule's votes add up across hosts with the same banner and the same clicks.
	foreach (q('SELECT r.container, r.hosts, r.selector, r.next, COUNT(DISTINCT v.user_id) AS n
		FROM rules r
		JOIN votes v ON v.rule_id = r.id AND v.generic = 1
		JOIN users u ON u.id = v.user_id AND u.blocked = 0
		WHERE r.blocked = 0 AND r.generic = 1
		GROUP BY r.container, r.hosts, r.selector, r.next') as $row) {
		$genericVotes[json_encode([$row['container'], $row['hosts'], $row['selector'], $row['next']])] = (int) $row['n'];
	}
	$out = [];
	foreach ($rows as $row) {
		// Rules stored before these checks existed.
		$steps = [['selector' => $row['selector'], 'text' => $texts[$row['id']] ?? ''], ...json_decode($row['next'] ?? '[]', true)];
		if (!isRuleHost($row['host']) || array_filter($steps, 'isDangerousStep')) {
			continue;
		}
		[$votes, $accept, $reject] = [(int) $row['votes'], (int) $row['accept'], (int) $row['reject']];
		$rule = [
			'key' => $row['rule_key'],
			'host' => $row['host'],
			'container' => $row['container'],
			'hosts' => json_decode($row['hosts'], true),
			'selector' => $row['selector'],
			'text' => $texts[$row['id']] ?? '',
			'action' => $accept > $reject ? 'accept' : ($reject > $accept ? 'reject' : ''),
			'generic' => $row['eligible'] && 2 * (int) $row['generic_votes'] >= $votes,
			'votes' => $votes,
			'accept' => $accept,
			'reject' => $reject,
		];
		if ($row['next'] !== null) {
			$rule['next'] = json_decode($row['next'], true);
		}
		if ($rule['generic']) {
			$rule['genericVotes'] = $genericVotes[json_encode([$row['container'], $row['hosts'], $row['selector'], $row['next']])] ?? 0;
		}
		$out[] = $rule;
	}
	return $out;
}

function h(?string $s): string {
	return htmlspecialchars((string) $s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
