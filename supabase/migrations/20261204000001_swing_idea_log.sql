-- Swing idea log — every swing idea the scanner emits (traded or not), labeled later by
-- replaying its stop/target bracket on daily bars. Used to measure whether scanner
-- confidence actually predicts outcomes (it was inversely related Aug–Dec 2026).
--
-- Written by: trade-scanner edge function (source='scanner'), backfill script (source='backfill').
-- Labeled by: auto-trader nightly job (outcome / outcome_r / outcome_days / labeled_at).

CREATE TABLE IF NOT EXISTS swing_idea_log (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scan_date        DATE NOT NULL,
    scanned_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ticker           TEXT NOT NULL,
    signal           TEXT NOT NULL CHECK (signal IN ('BUY', 'SELL')),
    source           TEXT NOT NULL DEFAULT 'scanner',
    llm_confidence   NUMERIC,          -- raw Pass 2 confidence, before SPY regime adjustment
    confidence       NUMERIC,          -- scanner confidence as written to trade_scans
    pass1_confidence NUMERIC,
    model            TEXT,
    price            NUMERIC NOT NULL, -- price at scan; replay shifts stop/target to it like the scheduler
    entry_price      NUMERIC,
    stop_loss        NUMERIC,
    target_price     NUMERIC,
    target_price2    NUMERIC,
    atr              NUMERIC,
    stop_pct         NUMERIC,          -- |entry − stop| / entry × 100
    rr1              NUMERIC,          -- reward:risk to target_price
    spy_above_50     BOOLEAN,
    features         JSONB NOT NULL DEFAULT '{}'::jsonb,
    outcome          TEXT CHECK (outcome IN ('target', 'stop', 'expiry', 'invalid')),
    outcome_r        NUMERIC,
    outcome_days     INT,
    labeled_at       TIMESTAMPTZ,
    paper_trade_id   UUID,
    UNIQUE (ticker, signal, scan_date)
);

CREATE INDEX IF NOT EXISTS swing_idea_log_unlabeled_idx ON swing_idea_log (scan_date) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS swing_idea_log_scan_date_idx ON swing_idea_log (scan_date DESC);

ALTER TABLE swing_idea_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can read swing_idea_log" ON swing_idea_log FOR SELECT USING (true);
CREATE POLICY "Anyone can insert swing_idea_log" ON swing_idea_log FOR INSERT WITH CHECK (true);
CREATE POLICY "Anyone can update swing_idea_log" ON swing_idea_log FOR UPDATE USING (true);
CREATE POLICY "Anyone can delete swing_idea_log" ON swing_idea_log FOR DELETE USING (true);

COMMENT ON TABLE swing_idea_log IS 'Every scanner swing idea + replayed bracket outcome — dataset for confidence calibration';
