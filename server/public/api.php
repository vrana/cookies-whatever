<?php
declare(strict_types=1);

// Shared rules API for the Cookies Whatever extension.
//   GET  api.php?action=rules                         all rules with vote counts (ETag, cacheable)
//   POST api.php?action=vote    {user, rule}          the user taught this rule
//   POST api.php?action=unvote  {user, key}           the user deleted / replaced it
//   POST api.php?action=report  {user, key, reason}   the shared rule clicks the wrong thing (REPORT_REASONS)

require __DIR__ . '/../lib.php';

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

function respond(int $status, array $data): never {
	http_response_code($status);
	echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
	exit;
}

try {
	$action = $_GET['action'] ?? '';
	$method = $_SERVER['REQUEST_METHOD'];
	if ($action === 'rules' && ($method === 'GET' || $method === 'HEAD')) {
		$body = json_encode(['version' => 1, 'rules' => exportRules()], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
		$etag = '"' . hash('sha256', $body) . '"';
		header("ETag: $etag");
		header('Cache-Control: public, max-age=3600');
		if (trim($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) {
			http_response_code(304);
			exit;
		}
		echo $body;
		exit;
	}
	if ($method !== 'POST' || !in_array($action, ['vote', 'unvote', 'report'], true)) {
		respond(404, ['error' => 'Unknown action']);
	}
	$input = json_decode(file_get_contents('php://input') ?: '', true);
	if (!is_array($input)) {
		respond(400, ['error' => 'Expected a JSON body']);
	}
	$user = checkUserId($input['user'] ?? null);
	$ipHash = ipHash($_SERVER['REMOTE_ADDR'] ?? '');
	if ($action === 'vote') {
		respond(200, ['ok' => true, 'key' => vote($user, $input['rule'] ?? null, $ipHash)]);
	}
	if ($action === 'report') {
		$ruleId = report($user, $input['key'] ?? null, $input['reason'] ?? null, $ipHash);
		if ($ruleId !== null) {
			try {
				mailReport($ruleId);
			} catch (Throwable $e) {
				error_log((string) $e); // the report is stored; a mail failure must not make the client retry
			}
		}
		respond(200, ['ok' => true]);
	}
	unvote($user, $input['key'] ?? null, $ipHash);
	respond(200, ['ok' => true]);
} catch (ApiError $e) {
	respond($e->getCode() ?: 400, ['error' => $e->getMessage()]);
} catch (Throwable $e) {
	error_log((string) $e);
	respond(500, ['error' => 'Server error']);
}
