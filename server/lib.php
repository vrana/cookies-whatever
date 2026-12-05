<?php
declare(strict_types=1);

// Keep in sync with BANNER_WORDS in src/selector.js.
const BANNER_WORDS = '~cookie|consent|gdpr|cmp|privacy|onetrust|didomi|cookiebot|usercentrics|quantcast|truste|trustarc|cookielaw|sourcepoint|iubenda|klaro|osano|termly|complianz|borlabs~i';

const LIMIT_WRITES_PER_IP = 500; // vote + unvote requests per IP hash per day
const LIMIT_NEW_USERS_PER_IP = 10; // new random IDs per IP hash per day
const LIMIT_VOTES_PER_USER = 200; // votes per user per day

final class ApiError extends Exception {
}

/** config.php (outside the web root) overlaid with CW_* environment variables (used by tests). */
function config(): array {
	static $config;
	if ($config === null) {
		$file = __DIR__ . '/config.php';
		$config = is_file($file) ? require $file : [];
		foreach (['db_host' => 'CW_DB_HOST', 'db_name' => 'CW_DB_NAME', 'db_user' => 'CW_DB_USER', 'db_pass' => 'CW_DB_PASS', 'admin_password_hash' => 'CW_ADMIN_HASH', 'ip_secret' => 'CW_IP_SECRET'] as $key => $env) {
			$value = getenv($env);
			if ($value !== false) {
				$config[$key] = $value;
			}
		}
		$config += ['db_host' => 'localhost', 'db_name' => 'vr_cookies', 'db_user' => '', 'db_pass' => '', 'admin_password_hash' => '', 'ip_secret' => ''];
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

/**
 * Validate a rule from the client. Returns [host, container, hosts, selector, text, generic].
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
	$container = optString($rule['container'] ?? null, 500, 'container');
	$hosts = $rule['hosts'] ?? [];
	if (!is_array($hosts) || !array_is_list($hosts) || count($hosts) > 5) {
		throw new ApiError('Invalid hosts');
	}
	foreach ($hosts as $h) {
		if (!is_string($h) || $h === '' || mb_strlen($h) > 500) {
			throw new ApiError('Invalid hosts');
		}
	}
	$selector = optString($rule['selector'] ?? null, 1000, 'selector');
	$text = optString($rule['text'] ?? null, 80, 'text') ?? '';
	if ($selector === null && $text === '') {
		throw new ApiError('Rule needs a selector or a text');
	}
	$anchor = $container ?? ($hosts[0] ?? '');
	$generic = !empty($rule['generic']) && $selector !== null && preg_match(BANNER_WORDS, $anchor);
	return [$host, $container, $hosts, $selector, $text, $generic];
}

/** Identity of a rule. Must match ruleKey() in src/share.js (JSON.stringify of the same array). */
function ruleKey(string $host, ?string $container, array $hosts, ?string $selector, string $text): string {
	$json = json_encode([$host, $container ?? '', $hosts, $selector ?? '', $selector !== null ? '' : $text], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_THROW_ON_ERROR);
	return hash('sha256', $json);
}

/** Increment a per-IP daily counter; throws when over the limit. */
function rateLimit(string $ipHash, string $kind, int $limit): void {
	q('DELETE FROM rate WHERE day < CURDATE()');
	$n = (int) q('SELECT n FROM rate WHERE ip_hash = ? AND day = CURDATE() AND kind = ?', [$ipHash, $kind])->fetchColumn();
	if ($n >= $limit) {
		throw new ApiError('Too many requests', 429);
	}
	q('INSERT INTO rate (ip_hash, day, kind, n) VALUES (?, CURDATE(), ?, 1) ON DUPLICATE KEY UPDATE n = n + 1', [$ipHash, $kind]);
}

function vote(string $user, mixed $rule, string $ipHash): string {
	[$host, $container, $hosts, $selector, $text, $generic] = normalizeRule($rule);
	rateLimit($ipHash, 'write', LIMIT_WRITES_PER_IP);
	if (!q('SELECT 1 FROM users WHERE id = ?', [$user])->fetchColumn()) {
		rateLimit($ipHash, 'user', LIMIT_NEW_USERS_PER_IP);
		q('INSERT IGNORE INTO users (id, created) VALUES (?, CURDATE())', [$user]);
	}
	$today = (int) q('SELECT COUNT(*) FROM votes WHERE user_id = ? AND created = CURDATE()', [$user])->fetchColumn();
	if ($today >= LIMIT_VOTES_PER_USER) {
		throw new ApiError('Too many votes today', 429);
	}
	$key = ruleKey($host, $container, $hosts, $selector, $text);
	q('INSERT INTO rules (rule_key, host, container, hosts, selector, generic, created) VALUES (?, ?, ?, ?, ?, ?, CURDATE())
		ON DUPLICATE KEY UPDATE generic = GREATEST(generic, VALUES(generic))', [$key, $host, $container, json_encode($hosts, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $selector, (int) $generic]);
	$ruleId = (int) q('SELECT id FROM rules WHERE rule_key = ?', [$key])->fetchColumn();
	q('INSERT INTO votes (rule_id, user_id, text, created) VALUES (?, ?, ?, CURDATE()) ON DUPLICATE KEY UPDATE text = VALUES(text)', [$ruleId, $user, $text]);
	return $key;
}

function unvote(string $user, mixed $key, string $ipHash): void {
	if (!is_string($key) || !preg_match('~^[0-9a-f]{64}$~', $key)) {
		throw new ApiError('Invalid key');
	}
	rateLimit($ipHash, 'write', LIMIT_WRITES_PER_IP);
	q('DELETE v FROM votes v JOIN rules r ON r.id = v.rule_id WHERE r.rule_key = ? AND v.user_id = ?', [$key, $user]);
}

/**
 * All rules with at least one vote from a non-blocked user, excluding blocked rules.
 * `votes`: distinct users who taught this exact rule. `genericVotes` (generic rules only): distinct users across all
 * generic rules with the same anchor and selector on any host.
 */
function exportRules(): array {
	$rows = q('SELECT r.id, r.rule_key, r.host, r.container, r.hosts, r.selector, r.generic, COUNT(*) AS votes
		FROM rules r
		JOIN votes v ON v.rule_id = r.id
		JOIN users u ON u.id = v.user_id AND u.blocked = 0
		WHERE r.blocked = 0
		GROUP BY r.id
		ORDER BY r.id')->fetchAll();
	$texts = [];
	foreach (q('SELECT v.rule_id, v.text, COUNT(*) AS n FROM votes v JOIN users u ON u.id = v.user_id AND u.blocked = 0 GROUP BY v.rule_id, v.text ORDER BY n DESC, v.text') as $row) {
		$texts[$row['rule_id']] ??= $row['text'];
	}
	$genericVotes = [];
	foreach (q('SELECT r.container, r.hosts, r.selector, COUNT(DISTINCT v.user_id) AS n
		FROM rules r
		JOIN votes v ON v.rule_id = r.id
		JOIN users u ON u.id = v.user_id AND u.blocked = 0
		WHERE r.blocked = 0 AND r.generic = 1
		GROUP BY r.container, r.hosts, r.selector') as $row) {
		$genericVotes[json_encode([$row['container'], $row['hosts'], $row['selector']])] = (int) $row['n'];
	}
	$out = [];
	foreach ($rows as $row) {
		$rule = [
			'key' => $row['rule_key'],
			'host' => $row['host'],
			'container' => $row['container'],
			'hosts' => json_decode($row['hosts'], true),
			'selector' => $row['selector'],
			'text' => $texts[$row['id']] ?? '',
			'generic' => (bool) $row['generic'],
			'votes' => (int) $row['votes'],
		];
		if ($rule['generic']) {
			$rule['genericVotes'] = $genericVotes[json_encode([$row['container'], $row['hosts'], $row['selector']])] ?? 0;
		}
		$out[] = $rule;
	}
	return $out;
}

function h(?string $s): string {
	return htmlspecialchars((string) $s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
