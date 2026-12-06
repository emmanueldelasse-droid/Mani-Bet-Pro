import {PLAYER_PRICE_PROTOCOL} from './player-price-model.mjs';

// A report that mentions no prices does not prove which bookmaker pages were visited.
// Compare each declared Winamax offer with both original D1 quote receipts.
export async function readReportPlayerCoverage(db){
  const store=db.withSession?db.withSession('first-primary'):db;
  const reports=`SELECT id,match_id,received_at,report_json FROM macfly_inbox
    WHERE received_at>=(SELECT activated_at FROM player_price_protocol WHERE id=?)
    AND json_extract(report_json,'$.experiment_id') IS NULL`;
  const [inventory,coverage]=await store.batch([
    store.prepare(`WITH reports AS (${reports}) SELECT count(*) reports_received,max(received_at) latest_report_at,
        count(CASE WHEN json_type(report_json,'$.verified_sportsbook_quotes')='array' THEN 1 END) reports_with_market_field FROM reports`)
      .bind(PLAYER_PRICE_PROTOCOL.id),
    store.prepare(`WITH reports AS (${reports}), raw AS (
      SELECT r.id,r.match_id,r.received_at,CASE WHEN j.type='object' THEN j.value ELSE '{}' END item
      FROM reports r JOIN json_each(r.report_json,'$.verified_sportsbook_quotes') j
      WHERE json_type(r.report_json,'$.verified_sportsbook_quotes')='array'
    ), declared AS (
      SELECT id,match_id,item,received_at,strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(item,'$.observed_at')) observed,
        strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(item,'$.event_start')) tip
      FROM raw WHERE json_extract(item,'$.bookmaker')='Winamax' AND json_extract(item,'$.market')='PLAYER_POINTS_OT'
    ), receipts AS (
      SELECT d.*,EXISTS(SELECT 1 FROM odds_study_quotes o JOIN odds_study_quotes u ON u.group_key=o.group_key
        AND u.match_id=o.match_id AND u.observed_at=o.observed_at AND u.bookmaker=o.bookmaker AND u.market=o.market AND u.subject=o.subject
        JOIN json_each(d.item,'$.sides') a JOIN json_each(d.item,'$.sides') b
        WHERE o.match_id=d.match_id AND o.bookmaker='Winamax' AND o.market='PLAYER_POINTS_OT'
          AND o.observed_at=d.observed AND o.subject=json_extract(d.item,'$.player_id') AND o.side='OVER' AND u.side='UNDER'
          AND json_extract(o.payload,'$.source')='MACFLY' AND json_extract(o.payload,'$.source_url')=json_extract(d.item,'$.source_url')
          AND o.received_at<d.tip AND u.received_at<d.tip AND d.observed<=d.received_at AND d.received_at<d.tip
          AND json_extract(d.item,'$.verified')=1 AND json_extract(d.item,'$.period')='FULL_GAME_OT'
          AND json_extract(d.item,'$.match_id')=d.match_id AND json_extract(o.payload,'$.quoted_team_id')=json_extract(d.item,'$.team_id')
          AND json_array_length(d.item,'$.sides')=2
          AND CASE WHEN a.type='object' THEN json_extract(a.value,'$.side') END='OVER'
          AND CASE WHEN b.type='object' THEN json_extract(b.value,'$.side') END='UNDER'
          AND o.decimal_odds=json_extract(CASE WHEN a.type='object' THEN a.value END,'$.decimal_odds') AND u.decimal_odds=json_extract(CASE WHEN b.type='object' THEN b.value END,'$.decimal_odds')
          AND json_extract(o.payload,'$.line')=json_extract(CASE WHEN a.type='object' THEN a.value END,'$.line') AND json_extract(u.payload,'$.line')=json_extract(CASE WHEN b.type='object' THEN b.value END,'$.line')
        ) paired FROM declared d
    ) SELECT count(*) reported_pairs,count(CASE WHEN paired THEN 1 END) pairs_with_quote_receipts,
        count(CASE WHEN NOT paired THEN 1 END) pairs_without_quote_receipts FROM receipts`)
      .bind(PLAYER_PRICE_PROTOCOL.id)
  ]);
  return {bookmaker:'Winamax',...inventory.results[0],...coverage.results[0]};
}
