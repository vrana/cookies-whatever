-- Reports of wrong shared rules.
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
