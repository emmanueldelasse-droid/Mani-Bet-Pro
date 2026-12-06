-- Run after the canonical Clippers URL is deployed. Repeated execution is safe.
-- The source failure, projected roster and original attempt times remain in D1.
CREATE TABLE IF NOT EXISTS player_odds_source_repairs (
  repair TEXT NOT NULL, match_id TEXT NOT NULL, tip TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  verified_index_url TEXT NOT NULL, window_json TEXT NOT NULL CHECK(json_valid(window_json)),
  tasks_json TEXT NOT NULL CHECK(json_type(tasks_json)='array'),
  PRIMARY KEY(repair,match_id,tip), FOREIGN KEY(match_id,tip) REFERENCES player_odds_windows(match_id,tip)
);
CREATE TRIGGER IF NOT EXISTS player_odds_source_repairs_keep_u BEFORE UPDATE ON player_odds_source_repairs
BEGIN SELECT RAISE(ABORT,'PLAYER_ODDS_SOURCE_REPAIR_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS player_odds_source_repairs_keep_d BEFORE DELETE ON player_odds_source_repairs
BEGIN SELECT RAISE(ABORT,'PLAYER_ODDS_SOURCE_REPAIR_IMMUTABLE'); END;

-- The two work-table updates are part of the one successful receipt INSERT. A
-- duplicate receipt or failed precondition cannot rewind work already in progress.
CREATE TRIGGER IF NOT EXISTS player_odds_clippers_repair_apply AFTER INSERT ON player_odds_source_repairs
WHEN NEW.repair='linesmart-la-clippers-20261206' AND NEW.match_id='401937100' AND NEW.tip='2026-12-07T00:00:00.000Z'
BEGIN
  UPDATE player_odds_tasks SET planned=0,status='PROJECTED',started_at=NULL,observed_at=NULL,
    recorded_at=NULL,source_url=NULL,staged_quotes=NULL,edition_id=NULL
    WHERE match_id=NEW.match_id AND tip=NEW.tip AND status IN('MATCH_IDENTITY_UNVERIFIED','NOT_VERIFIED_IN_INDEX');
  SELECT RAISE(ABORT,'PLAYER_ODDS_REPAIR_TASK_COUNT') WHERE changes()<>22;
  UPDATE player_odds_windows SET status='OPEN',mode='AWAITING_INDEX',generation=generation+1,
    lease=NULL,lease_until=NULL,index_status=NULL,index_url=NULL,index_at=NULL,index_json=NULL
    WHERE match_id=NEW.match_id AND tip=NEW.tip AND status='DONE' AND generation=7
      AND created_at='2026-12-06T18:01:59.943Z' AND tip>strftime('%Y-%m-%dT%H:%M:%fZ','now');
  SELECT RAISE(ABORT,'PLAYER_ODDS_REPAIR_WINDOW_CHANGED') WHERE changes()<>1;
END;

INSERT OR IGNORE INTO player_odds_source_repairs(repair,match_id,tip,verified_index_url,window_json,tasks_json)
SELECT 'linesmart-la-clippers-20261206',w.match_id,w.tip,
  'https://linesmart.app/nba/games/la-clippers-at-minnesota-timberwolves-2026-12-06/',
  json_object('match_id',w.match_id,'tip',w.tip,'edition_id',w.edition_id,'created_at',w.created_at,
    'status',w.status,'mode',w.mode,'generation',w.generation,'sent_generation',w.sent_generation,
    'lease',w.lease,'lease_until',w.lease_until,'index_status',w.index_status,'index_url',w.index_url,
    'index_at',w.index_at,'index_json',json(w.index_json)),
  (SELECT json_group_array(json(s.task)) FROM (
    SELECT json_object('match_id',t.match_id,'tip',t.tip,'player_id',t.player_id,'team_id',t.team_id,
      'player_name',t.player_name,'ranking',t.ranking,'planned',t.planned,'status',t.status,
      'started_at',t.started_at,'observed_at',t.observed_at,'recorded_at',t.recorded_at,
      'source_url',t.source_url,'staged_quotes',t.staged_quotes,'edition_id',t.edition_id) AS task
    FROM player_odds_tasks t WHERE t.match_id=w.match_id AND t.tip=w.tip ORDER BY t.ranking,t.player_id) s)
FROM player_odds_windows w JOIN published_forecasts e ON e.id=w.edition_id
JOIN published_forecast_heads h ON h.match_id=w.match_id JOIN published_forecasts current ON current.id=h.edition_id
WHERE w.match_id='401937100' AND w.tip='2026-12-07T00:00:00.000Z' AND w.edition_id=702
  AND w.created_at='2026-12-06T18:01:59.943Z' AND w.index_at='2026-12-06T18:07:49.917Z'
  AND w.status='DONE' AND w.mode='FALLBACK_TOP_4' AND w.generation=7 AND w.sent_generation=6
  AND w.lease IS NULL AND w.lease_until IS NULL AND w.tip>strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND w.index_status='UNAVAILABLE' AND json_extract(w.index_json,'$.reason')='HTTP_404'
  AND w.index_url='https://linesmart.app/nba/games/los-angeles-clippers-at-minnesota-timberwolves-2026-12-06/'
  AND e.match_id=w.match_id AND e.tip=w.tip AND current.match_id=w.match_id AND current.tip=w.tip
  AND json_extract(current.payload,'$.home.id')='16' AND json_extract(current.payload,'$.away.id')='12'
  AND (SELECT count(*) FROM player_odds_tasks t WHERE t.match_id=w.match_id AND t.tip=w.tip)=22
  AND (SELECT count(*) FROM player_odds_tasks t WHERE t.match_id=w.match_id AND t.tip=w.tip AND t.status='MATCH_IDENTITY_UNVERIFIED')=4
  AND (SELECT count(*) FROM player_odds_tasks t WHERE t.match_id=w.match_id AND t.tip=w.tip AND t.status='NOT_VERIFIED_IN_INDEX')=18
  AND NOT EXISTS(SELECT 1 FROM player_odds_tasks t WHERE t.match_id=w.match_id AND t.tip=w.tip AND t.staged_quotes IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM odds_study_quotes q WHERE q.match_id=w.match_id AND q.market='PLAYER_POINTS_OT')
  AND NOT EXISTS(SELECT 1 FROM odds_study_decisions d WHERE d.match_id=w.match_id AND d.market='PLAYER_POINTS_OT');

-- The regular repair timer and Queue take the next generation. A fresh price
-- must still pass the normal source, identity, freshness and pregame checks.
DROP TRIGGER IF EXISTS player_odds_clippers_repair_apply;
