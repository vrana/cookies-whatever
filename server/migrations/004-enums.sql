-- votes.action and rate.kind take only a few values: ENUM instead of VARCHAR.
ALTER TABLE votes MODIFY action ENUM('', 'accept', 'reject') NOT NULL DEFAULT '';
ALTER TABLE rate MODIFY kind ENUM('write', 'user') NOT NULL;
