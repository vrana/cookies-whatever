-- Votes carry the user's Accept/Reject classification and their generic choice.
-- Run once on databases created from the schema before this change.
ALTER TABLE votes
	ADD COLUMN action VARCHAR(8) NOT NULL DEFAULT '' AFTER text,
	ADD COLUMN generic TINYINT NOT NULL DEFAULT 0 AFTER action;
UPDATE votes v JOIN rules r ON r.id = v.rule_id SET v.generic = r.generic;
