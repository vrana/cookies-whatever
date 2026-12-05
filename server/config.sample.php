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
];
