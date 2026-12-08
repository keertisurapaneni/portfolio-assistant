-- options-scalp.ts has selected and written paper_trades.metadata since #414 (Jun 5) —
-- partial exits, runner stop, break-even premium — but the column never existed, so
-- manageScalpPositions' query failed (42703) and scalp targets/stops never ran.
ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS metadata JSONB;
