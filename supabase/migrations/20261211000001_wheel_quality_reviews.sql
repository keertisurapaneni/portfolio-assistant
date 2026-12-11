-- Daily re-check of wheel quality-list names the wheel holds (shares or open options).
-- Three failed reviews in a row demote the name to off-list handling; three passes restore it.
CREATE TABLE IF NOT EXISTS wheel_quality_reviews (
  ticker            TEXT        NOT NULL,
  review_date       DATE        NOT NULL,
  passed            BOOLEAN     NOT NULL,
  fundamental_grade TEXT,
  fundamental_score INTEGER,
  red_flag          TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ticker, review_date)
);

ALTER TABLE wheel_quality_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read wheel_quality_reviews"   ON wheel_quality_reviews FOR SELECT USING (true);
CREATE POLICY "Anyone can insert wheel_quality_reviews" ON wheel_quality_reviews FOR INSERT WITH CHECK (true);
CREATE POLICY "Anyone can update wheel_quality_reviews" ON wheel_quality_reviews FOR UPDATE USING (true);
CREATE POLICY "Anyone can delete wheel_quality_reviews" ON wheel_quality_reviews FOR DELETE USING (true);
