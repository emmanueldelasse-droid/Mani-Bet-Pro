import {PLAYER_PRICE_PROTOCOL} from './player-price-model.mjs';

// Inputs are first published player-market decisions, including passes. Results and
// corrections become available only at their D1 recording time. A player-match is
// used once even when several books quoted it. Prices never enter this training set.
export const historySql = `WITH
 candidates AS MATERIALIZED (
  SELECT d.id,d.edition_id,d.match_id,d.subject player_id,d.decided_at,
   coalesce(json_extract(d.payload,'$.player_price_variant.information_at'),d.decided_at) information_at,
   json_extract(d.payload,'$.projection') projected_points,
   CAST(json_extract(d.payload,'$.team_id') AS TEXT) team_id,
   row_number() OVER(PARTITION BY d.match_id,d.subject ORDER BY d.decided_at,d.id) priority
  FROM odds_study_decisions d
  WHERE d.market='PLAYER_POINTS_OT' AND d.decided_at>=?2 AND d.decided_at<?1
   AND d.match_id<>?3 AND d.rule_id='published-sportsbook-markets-v1'
   AND json_type(d.payload,'$.projection') IN ('real','integer') AND json_extract(d.payload,'$.projection')>=0
   AND json_extract(d.payload,'$.reason') NOT IN ('PLAYER_TEAM_MISMATCH','CONFLICTING_OFFERS')
 ), edition_times AS MATERIALIZED (
  SELECT p.id,p.tip,p.published_at,
    CASE WHEN CAST(json_extract(p.payload,'$.study.pair.primary.game_id') AS TEXT)=p.match_id THEN
      strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(p.payload,'$.study.pair.primary.at')) END study_at,
    strftime('%Y-%m-%dT%H:%M:%fZ',coalesce(json_extract(p.payload,'$.independent_analysis.advanced.forecast_calculated_at'),
      json_extract(p.payload,'$.checked_at'))) advanced_at
  FROM published_forecasts p WHERE p.id IN (SELECT edition_id FROM candidates WHERE priority=1)
 ), basis AS MATERIALIZED (
  SELECT c.*,e.tip,
    CASE WHEN e.study_at<=c.information_at THEN 'study' ELSE 'advanced' END source,
    CASE WHEN e.study_at<=c.information_at THEN e.study_at ELSE e.advanced_at END forecast_at
  FROM candidates c JOIN edition_times e ON e.id=c.edition_id
  WHERE c.priority=1 AND e.published_at<=c.information_at AND c.decided_at<e.tip
 ), player_lists AS MATERIALIZED (
  SELECT b.edition_id,b.source,
    json_extract(p.payload,CASE b.source WHEN 'study' THEN '$.study.pair.primary.player_points'
      ELSE '$.independent_analysis.advanced.player_points' END) groups
  FROM (SELECT DISTINCT edition_id,source FROM basis) b JOIN published_forecasts p ON p.id=b.edition_id
 ), minutes AS MATERIALIZED (
  SELECT l.edition_id,l.source,CAST(json_extract(j.value,'$.id') AS TEXT) player,
    coalesce(json_extract(j.value,'$.projected_minutes_if_active'),json_extract(j.value,'$.minutes_if_active')) minutes,
    coalesce(json_extract(j.value,'$.predicted_points_if_active'),json_extract(j.value,'$.points_if_active')) projected_points
  FROM player_lists l,json_each(l.groups) side,json_each(side.value,'$.players') j
  WHERE side.key IN ('home','away')
 ), observations AS MATERIALIZED (
  SELECT b.match_id,b.tip,b.recorded_at box_recorded,f.recorded_at final_recorded,b.payload,
   b.id box_id,f.id final_id
  FROM published_final_observations b JOIN published_final_observations f
   ON f.id=(SELECT o.id FROM published_final_observations o WHERE o.kind='FINAL'
    AND o.match_id=b.match_id AND o.tip=b.tip AND o.recorded_at<?1 ORDER BY o.observed_at DESC,o.id DESC LIMIT 1)
  WHERE b.kind='BOX' AND b.tip>=?2 AND b.tip<?1 AND b.match_id IN (SELECT match_id FROM candidates WHERE priority=1)
   AND b.id=(SELECT o.id FROM published_final_observations o WHERE o.kind='BOX' AND o.match_id=b.match_id
    AND o.tip=b.tip AND o.recorded_at<?1 ORDER BY o.observed_at DESC,o.id DESC LIMIT 1)
   AND json_extract(b.payload,'$.home_id')=json_extract(f.payload,'$.home.id')
   AND json_extract(b.payload,'$.away_id')=json_extract(f.payload,'$.away.id')
   AND json_extract(b.payload,'$.final_score.home')=json_extract(f.payload,'$.home.score')
   AND json_extract(b.payload,'$.final_score.away')=json_extract(f.payload,'$.away.score')
 ), actuals AS MATERIALIZED (
  SELECT o.match_id,o.tip,t.key team_id,CAST(json_extract(j.value,'$.id') AS TEXT) player_id,
   json_extract(j.value,'$.points') actual_points, max(o.box_recorded,o.final_recorded) available_at,
   o.box_id,o.final_id
  FROM observations o,json_each(o.payload,'$.teams') t,json_each(t.value,'$.players') j
  WHERE json_type(j.value,'$.minutes') IN ('integer','real') AND json_extract(j.value,'$.minutes')>0
   AND json_type(j.value,'$.points')='integer' AND json_extract(j.value,'$.points')>=0
 )
 SELECT c.match_id,c.player_id,c.projected_points,m.minutes projected_minutes,a.actual_points,a.available_at,
   c.id decision_id,c.edition_id,a.box_id,a.final_id
 FROM basis c
 JOIN actuals a ON a.match_id=c.match_id AND a.tip=c.tip AND a.team_id=c.team_id AND a.player_id=c.player_id
 JOIN minutes m ON m.edition_id=c.edition_id AND m.source=c.source AND m.player=c.player_id AND m.projected_points=c.projected_points
 WHERE c.forecast_at<=c.information_at AND julianday(c.information_at)-julianday(c.forecast_at)<=8.0/24
 ORDER BY c.match_id,c.player_id`;

export async function readPlayerPriceHistory(store,at,matchId){
  // A fixed trailing window, relative to the information cutoff for this pair.
  const since=new Date(Date.parse(at)-PLAYER_PRICE_PROTOCOL.history_days*86400000).toISOString();
  return (await store.prepare(historySql).bind(at,since,String(matchId)).all()).results;
}
