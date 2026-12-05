<?php
// Copy to config.php (next to lib.php, outside the web root public/) and fill in.
return [
	'db_host' => 'localhost',
	'db_name' => 'vr_cookies',
	'db_user' => '',
	'db_pass' => '',
	// php -r "echo password_hash('your password', PASSWORD_DEFAULT), PHP_EOL;"
	'admin_password_hash' => '',
	// Any long random string; used to hash IPs for per-day rate limiting. php -r "echo bin2hex(random_bytes(32)), PHP_EOL;"
	'ip_secret' => '',
	// Where reports of wrong shared rules are mailed (PHP mail(); at most one mail per rule per day). Empty: no mail.
	'report_email' => '',
	// The admin page's address, for the link in report mails, e.g. https://cookies.vrana.cz/admin.php
	'admin_url' => '',
	// Database for npm test / php server/test.php, with the credentials above; its tables are dropped and recreated.
	// Must end with _test. Default: db_name . '_test'.
	// 'test_db_name' => 'vr_cookies_test',
];
