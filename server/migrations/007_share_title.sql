-- Titles stay private unless the creator chooses to show them on the share page.
ALTER TABLE jobs ADD COLUMN share_title BOOLEAN NOT NULL DEFAULT false;
