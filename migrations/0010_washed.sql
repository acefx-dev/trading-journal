-- A trade the trader marks as washed (scratched at about break-even) counts as neither a win nor a loss.
ALTER TABLE ideas ADD COLUMN washed INTEGER NOT NULL DEFAULT 0;
