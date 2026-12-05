-- Multi-step rules: the clicks after the first one, as JSON. Existing rules are one-click (NULL).
ALTER TABLE rules ADD COLUMN next TEXT NULL AFTER selector;
