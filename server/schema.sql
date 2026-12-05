-- Cookies Whatever shared rules. Production DB: vr_cookies.
-- No PII: users are random client-generated IDs, dates have day granularity, IPs are only kept as a
-- keyed hash for one day (rate limiting).

CREATE TABLE IF NOT EXISTS users (
	id CHAR(32) NOT NULL PRIMARY KEY, -- random 128-bit hex from the extension
	created DATE NOT NULL,
	blocked TINYINT NOT NULL DEFAULT 0, -- all votes of a blocked user are ignored
	note VARCHAR(255) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rules (
	id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
	rule_key CHAR(64) NOT NULL UNIQUE, -- sha256, see ruleKey() in lib.php and src/share.js
	host VARCHAR(253) NOT NULL, -- host of the frame showing the banner
	container VARCHAR(500) NULL, -- banner fingerprint
	hosts TEXT NOT NULL, -- JSON array of shadow-host selectors
	selector VARCHAR(1000) NULL,
	next TEXT NULL, -- JSON array of the clicks after the first one; NULL for a one-click rule
	generic TINYINT NOT NULL DEFAULT 0, -- eligible for generic use: the anchor looks like a consent banner
	blocked TINYINT NOT NULL DEFAULT 0,
	created DATE NOT NULL,
	KEY (host)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS votes (
	rule_id INT UNSIGNED NOT NULL,
	user_id CHAR(32) NOT NULL,
	text VARCHAR(80) NOT NULL DEFAULT '', -- button text as this user saw it (language varies)
	action ENUM('', 'accept', 'reject') NOT NULL DEFAULT '', -- as this user classified the button; '' when unknown
	generic TINYINT NOT NULL DEFAULT 0, -- this user wants it applied on other sites with the same banner
	created DATE NOT NULL,
	PRIMARY KEY (rule_id, user_id),
	KEY (user_id),
	FOREIGN KEY (rule_id) REFERENCES rules (id) ON DELETE CASCADE,
	FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- A user's report that a shared rule clicks the wrong thing.
CREATE TABLE IF NOT EXISTS reports (
	rule_id INT UNSIGNED NOT NULL,
	user_id CHAR(32) NOT NULL,
	reason ENUM('accepted', 'rejected', 'wrong', 'broke') NOT NULL, -- REPORT_REASONS in lib.php and src/share.js
	dismissed TINYINT NOT NULL DEFAULT 0, -- the admin kept the rule; a new report from the same user reopens it
	created DATE NOT NULL,
	PRIMARY KEY (rule_id, user_id),
	KEY (user_id),
	FOREIGN KEY (rule_id) REFERENCES rules (id) ON DELETE CASCADE,
	FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rate (
	ip_hash CHAR(64) NOT NULL, -- HMAC of the IP with config ip_secret; rows from previous days are deleted
	day DATE NOT NULL,
	kind ENUM('write', 'user') NOT NULL, -- rateLimit() in lib.php
	n INT UNSIGNED NOT NULL DEFAULT 0,
	PRIMARY KEY (ip_hash, day, kind)
) ENGINE=InnoDB DEFAULT CHARSET=ascii;
