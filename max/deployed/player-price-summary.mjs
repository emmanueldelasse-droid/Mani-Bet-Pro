import {PLAYER_POINTS_PARSER_VERSION} from './player-odds.mjs';
import {readReportPlayerCoverage} from './research-player-coverage.mjs';
import {PLAYER_PRICE_PROTOCOL} from './player-price-model.mjs';

const paired = `SELECT d.id,d.bookmaker,d.match_id,d.edition_id,d.decided_at,d.payload,
    json_extract(d.payload,'$.tip') tip,json_extract(d.payload,'$.selected') current_pick,
    json_extract(d.payload,'$.player_price_variant.selected') variant_pick
  FROM odds_study_decisions d
  WHERE d.market='PLAYER_POINTS_OT' AND json_extract(d.payload,'$.player_price_variant.model_version')=?`;
const outcomes = `WITH paired AS (${paired}), outcomes AS (
  SELECT p.*,
    CASE WHEN NOT p.current_pick THEN 'PASS' ELSE coalesce(c.status,'PENDING') END c_status,
    CASE WHEN NOT p.variant_pick THEN 'PASS' ELSE coalesce(v.status,'PENDING') END v_status,
    c.net_units c_net,v.net_units v_net FROM paired p
  LEFT JOIN odds_study_settlements c ON c.id=(SELECT l.id FROM odds_study_settlements l
    WHERE l.decision_id=p.id ORDER BY l.observed_at DESC,l.id DESC LIMIT 1)
  LEFT JOIN player_price_settlements v ON v.id=(SELECT l.id FROM player_price_settlements l
    WHERE l.decision_id=p.id ORDER BY l.observed_at DESC,l.id DESC LIMIT 1)
)`;
const closed="('WON','LOST','PUSH','VOID')";
const countSummary = `${outcomes}, arms AS (
  SELECT bookmaker,'current' arm,c_status status,c_net net,substr(tip,1,10) day FROM outcomes
  UNION ALL SELECT bookmaker,'variant',v_status,v_net,substr(tip,1,10) FROM outcomes
), days AS (
  SELECT bookmaker,arm,day,sum(net) net FROM arms WHERE status IN ${closed} GROUP BY bookmaker,arm,day
), ranked_days AS (
  SELECT *,row_number() OVER(PARTITION BY bookmaker,arm ORDER BY net DESC,day) rank FROM days
), concentration AS (
  SELECT bookmaker,arm,CASE WHEN count(*)>2 THEN sum(CASE WHEN rank>2 THEN net ELSE 0 END) END outside_top_two
  FROM ranked_days GROUP BY bookmaker,arm
)
SELECT a.bookmaker,a.arm,count(*) opportunities,sum(status!='PASS') selections,sum(status='PASS') passes,
  sum(status IN ${closed}) settled,sum(status='WON') wins,sum(status='LOST') losses,
  sum(status='PUSH') pushes,sum(status='VOID') voids,sum(status='PENDING') pending,
  sum(status='UNSETTLEABLE') unsettleable,sum(CASE WHEN status IN ${closed} THEN net END) net_units,
  count(DISTINCT CASE WHEN status IN ${closed} THEN day END) settled_dates,k.outside_top_two
FROM arms a LEFT JOIN concentration k ON k.bookmaker=a.bookmaker AND k.arm=a.arm GROUP BY a.bookmaker,a.arm`;
const comparable = `(current_pick OR variant_pick) AND c_status NOT IN ('PENDING','UNSETTLEABLE')
   AND v_status NOT IN ('PENDING','UNSETTLEABLE')`;
const cohortSummary = `${outcomes}, selected_dates AS (
  SELECT bookmaker,substr(tip,1,10) day,sum(${comparable}) completed,count(*) selected_rows
  FROM outcomes WHERE current_pick OR variant_pick GROUP BY bookmaker,day
), date_counts AS (
  SELECT bookmaker,sum(completed=selected_rows) complete_days,sum(completed>0 AND completed<selected_rows) partial_days
  FROM selected_dates GROUP BY bookmaker
)
 SELECT bookmaker,count(*) opportunities,count(DISTINCT match_id) games,
   count(DISTINCT substr(tip,1,10)) dates,sum(current_pick AND variant_pick) both_selected,
   sum(${comparable}) completed_pairs,coalesce(max(complete_days),0) completed_dates,coalesce(max(partial_days),0) partially_completed_dates,
   sum(CASE WHEN ${comparable} THEN coalesce(v_net,0)-coalesce(c_net,0) END) paired_delta_units
 FROM outcomes LEFT JOIN date_counts USING(bookmaker) GROUP BY bookmaker`;
// Equity changes when a result or correction is registered; stakes for passes never enter the trajectory.
const riskSummary = `WITH paired AS (${paired}), changes AS (
  SELECT p.bookmaker,'current' arm,p.id,s.id settlement_id,s.settled_at,coalesce(s.net_units,0) value
    FROM paired p JOIN odds_study_settlements s ON s.decision_id=p.id WHERE p.current_pick
  UNION ALL SELECT p.bookmaker,'variant',p.id,s.id,s.settled_at,coalesce(s.net_units,0)
    FROM paired p JOIN player_price_settlements s ON s.decision_id=p.id WHERE p.variant_pick
), deltas AS (
  SELECT *,value-lag(value,1,0) OVER(PARTITION BY arm,id ORDER BY settled_at,settlement_id) delta FROM changes
), moments AS (
  SELECT bookmaker,arm,settled_at,sum(delta) change FROM deltas GROUP BY bookmaker,arm,settled_at
), equity AS (
  SELECT *,sum(change) OVER(PARTITION BY bookmaker,arm ORDER BY settled_at) cumulative FROM moments
), drawdowns AS (
  SELECT *,max(0,max(cumulative) OVER(PARTITION BY bookmaker,arm ORDER BY settled_at))-cumulative dd FROM equity
) SELECT bookmaker,arm,max(dd) max_drawdown_units FROM drawdowns GROUP BY bookmaker,arm`;
// D1 timestamps on the edition, both original quotes and the atomic decision provide independent timing evidence.
const evidenceJoins = `LEFT JOIN published_forecasts e ON e.id=p.edition_id AND e.match_id=p.match_id
  LEFT JOIN odds_study_quotes o ON o.id=json_extract(p.payload,'$.player_price_variant.over_quote_id')
  LEFT JOIN odds_study_quotes u ON u.id=json_extract(p.payload,'$.player_price_variant.under_quote_id')`;
const verified = `e.published_at<=p.decided_at AND e.tip=p.tip AND p.decided_at<e.tip
  AND o.side='OVER' AND u.side='UNDER' AND o.group_key=u.group_key
  AND o.bookmaker=p.bookmaker AND u.bookmaker=p.bookmaker AND o.match_id=p.match_id AND u.match_id=p.match_id
  AND o.subject=json_extract(p.payload,'$.player_id') AND u.subject=o.subject
  AND o.market='PLAYER_POINTS_OT' AND u.market=o.market
  AND o.observed_at<=o.received_at AND u.observed_at<=u.received_at
  AND o.received_at<=p.decided_at AND u.received_at<=p.decided_at
  AND json_extract(p.payload,'$.player_price_variant.information_at')<=p.decided_at
  AND (json_extract(p.payload,'$.player_price_variant.training.latest_available_at') IS NULL OR
       json_extract(p.payload,'$.player_price_variant.training.latest_available_at')<
       json_extract(p.payload,'$.player_price_variant.information_at'))`;
// A pre-tip clock proves when a decision was made. Only the original price
// receipts can also establish that the source really identified a points market.
const marketEvidence = `CASE
  WHEN json_extract(o.payload,'$.source')='LineSmart' AND json_extract(u.payload,'$.source')='LineSmart'
    AND json_extract(o.payload,'$.market_parser_version')='${PLAYER_POINTS_PARSER_VERSION}'
    AND json_extract(u.payload,'$.market_parser_version')='${PLAYER_POINTS_PARSER_VERSION}'
    AND json_extract(o.payload,'$.market_card_label')='Points' AND json_extract(u.payload,'$.market_card_label')='Points'
    AND json_extract(o.payload,'$.market_card_line') IS json_extract(u.payload,'$.market_card_line')
    THEN 'LINESMART_POINTS_CARD'
  WHEN json_extract(o.payload,'$.source')='MACFLY' AND json_extract(u.payload,'$.source')='MACFLY'
    THEN 'DIRECT_REPORTED_MARKET'
  ELSE 'UNVERIFIED_MARKET' END`;
const marketQualified = `SELECT p.* FROM (${paired}) p ${evidenceJoins}
  WHERE (${marketEvidence})!='UNVERIFIED_MARKET' AND (${verified})`;
const proofSummary = `WITH paired AS (${paired}) SELECT p.bookmaker,
  count(CASE WHEN ${verified} THEN 1 END) verified_pretip FROM paired p ${evidenceJoins} GROUP BY p.bookmaker`;
const recentDecisions = `WITH paired AS (${paired}), ranked AS (
  SELECT p.*,row_number() OVER(PARTITION BY bookmaker ORDER BY id DESC) position FROM paired p
) SELECT p.id,p.bookmaker,p.match_id,p.edition_id,p.decided_at,p.tip,
    json_extract(p.payload,'$.player_name') player_name,json_extract(p.payload,'$.player_id') player_id,
    json_extract(p.payload,'$.selected') current_pick,json_extract(p.payload,'$.side') current_side,
    json_extract(p.payload,'$.reason') current_reason,json_extract(p.payload,'$.player_price_variant') variant,
    o.observed_at,o.received_at over_received_at,u.received_at under_received_at,u.observed_at under_observed_at,
    json_extract(o.payload,'$.source_url') source_url,o.decimal_odds over_odds,u.decimal_odds under_odds,
    ${marketEvidence} market_evidence,json_extract(o.payload,'$.market_parser_version') market_parser_version,
    json_extract(o.payload,'$.market_card_label') market_card_label,json_extract(o.payload,'$.market_card_line') market_card_line,
    e.published_at,CASE WHEN ${verified} THEN 1 ELSE 0 END pre_tip_verified
  FROM ranked p ${evidenceJoins} WHERE position<=5 ORDER BY p.bookmaker,p.id DESC`;
const excludedReasons = `SELECT bookmaker,json_extract(payload,'$.player_price_exclusion.reason') reason,count(*) count
  FROM odds_study_decisions WHERE market='PLAYER_POINTS_OT' AND json_extract(payload,'$.player_price_exclusion.model_version')=?
  GROUP BY bookmaker,reason ORDER BY count DESC`;
const passReasons = `WITH paired AS (${paired}), reasons AS (
  SELECT bookmaker,'current' arm,json_extract(payload,'$.reason') reason FROM paired WHERE NOT current_pick
  UNION ALL SELECT bookmaker,'variant',json_extract(payload,'$.player_price_variant.reason') FROM paired WHERE NOT variant_pick
) SELECT bookmaker,arm,reason,count(*) count FROM reasons GROUP BY bookmaker,arm,reason ORDER BY count DESC`;
// Start with published games so a missing collection window remains visible.
const coverageWindows = `WITH games AS (
  SELECT p.match_id,p.tip,json_extract(p.payload,'$.home.name') home,json_extract(p.payload,'$.away.name') away
  FROM published_forecast_heads h JOIN published_forecasts p ON p.id=h.edition_id
  JOIN player_price_protocol pr ON pr.id=?1
  WHERE p.tip>pr.activated_at AND p.tip>=?2 AND p.tip<=?3
), profiles AS (
  SELECT t.match_id,t.tip,count(*) projected,sum(t.status='OBSERVED') observed,
    sum(t.status IN ('NOT_LISTED','NOT_VERIFIED_IN_INDEX')) outside_index
  FROM games g JOIN player_odds_tasks t ON t.match_id=g.match_id AND t.tip=g.tip GROUP BY t.match_id,t.tip
), decisions AS (
  SELECT g.match_id,g.tip,
    sum(d.bookmaker='DraftKings' AND json_extract(o.payload,'$.source')='LineSmart') linesmart_compared,
    sum(d.bookmaker='Winamax') winamax_compared
  FROM games g JOIN odds_study_decisions d ON d.match_id=g.match_id
  JOIN odds_study_quotes o ON o.id=json_extract(d.payload,'$.player_price_variant.over_quote_id')
  WHERE d.market='PLAYER_POINTS_OT' AND json_extract(d.payload,'$.tip')=g.tip
    AND json_extract(d.payload,'$.player_price_variant.model_version')=?1 GROUP BY g.match_id,g.tip
)
SELECT g.*,w.status window_status,coalesce(t.projected,0) tracked_profiles,coalesce(t.observed,0) observed_profiles,
  coalesce(t.outside_index,0) outside_index,coalesce(d.linesmart_compared,0) linesmart_compared,coalesce(d.winamax_compared,0) winamax_compared
FROM games g LEFT JOIN player_odds_windows w ON w.match_id=g.match_id AND w.tip=g.tip
LEFT JOIN profiles t ON t.match_id=g.match_id AND t.tip=g.tip LEFT JOIN decisions d ON d.match_id=g.match_id AND d.tip=g.tip
ORDER BY g.tip,g.match_id`;
const round=value=>Number.isFinite(value)?Number(value.toFixed(6)):null;
function armSummary(stats,risk,reasons){
  const counts={};
  for(const key of ['selections','passes','settled','wins','losses','pushes','voids','pending','unsettleable','settled_dates'])counts[key]=stats?.[key]??0;
  return {...counts,net_units:round(stats?.net_units),net_excluding_top_two_dates:round(stats?.outside_top_two),roi:counts.settled?round(stats.net_units/counts.settled):null,
    net_if_unsettleable_lost:counts.unsettleable?round((stats.net_units??0)-counts.unsettleable):null,
    max_drawdown_units:counts.settled?round(risk?.max_drawdown_units):null,pass_reasons:reasons};
}
function evidence(row){
  const {variant:raw,...r}=row,v=JSON.parse(raw);
  return {...r,current_pick:Boolean(r.current_pick),variant:v,pre_tip_verified:Boolean(r.pre_tip_verified)};
}
export async function playerPriceSummary(db,now=Date.now()){
  const store=db.withSession?db.withSession('first-primary'):db;
  const from=new Date(now-24*3600000).toISOString(),to=new Date(now+24*3600000).toISOString();
  const statements=[
    'SELECT activated_at FROM player_price_protocol WHERE id=?',cohortSummary,countSummary,riskSummary,passReasons,recentDecisions,proofSummary,excludedReasons
  ].map(sql=>store.prepare(sql).bind(PLAYER_PRICE_PROTOCOL.id));
  statements.push(store.prepare(coverageWindows).bind(PLAYER_PRICE_PROTOCOL.id,from,to));
  // Identical grading, drawdown and calendar rules in the certified cohort.
  const metrics=[cohortSummary,countSummary,riskSummary,passReasons];
  statements.push(...metrics.map(sql=>store.prepare(sql.replace(paired,marketQualified)).bind(PLAYER_PRICE_PROTOCOL.id)));
  const [protocol,cohorts,stats,risks,reasons,recent,proof,excluded,coverage,qCohorts,qStats,qRisks,qReasons]=await store.batch(statements);
  const winamaxReports=await readReportPlayerCoverage(store);
  function bookMetrics(bookmaker,cohorts,stats,risks,reasons){
    const row=cohorts.results.find(r=>r.bookmaker===bookmaker);
    const arm=name=>armSummary(stats.results.find(r=>r.bookmaker===bookmaker&&r.arm===name),
      risks.results.find(r=>r.bookmaker===bookmaker&&r.arm===name),reasons.results.filter(r=>r.bookmaker===bookmaker&&r.arm===name)
        .map(({reason,count})=>({reason,count})));
    return {opportunities:row?.opportunities??0,games:row?.games??0,dates:row?.dates??0,
      completed_dates:row?.completed_dates??0,partially_completed_dates:row?.partially_completed_dates??0,both_selected:row?.both_selected??0,
      completed_pairs:row?.completed_pairs??0,paired_delta_units:round(row?.paired_delta_units),current:arm('current'),variant:arm('variant')};
  }
  const bookmakers=[...new Set(['Winamax','DraftKings',...cohorts.results.map(r=>r.bookmaker),...excluded.results.map(r=>r.bookmaker)])].map(bookmaker=>{
    const all=bookMetrics(bookmaker,cohorts,stats,risks,reasons);
    const qualified=bookMetrics(bookmaker,qCohorts,qStats,qRisks,qReasons);
    const unverified=all.opportunities-qualified.opportunities;
    // Do not publish a return or drawdown for a mixed-provenance cohort.
    if(unverified){
      all.paired_delta_units=null;
      for(const arm of [all.current,all.variant]){
        for(const key of ['net_units','roi','max_drawdown_units','net_excluding_top_two_dates','net_if_unsettleable_lost'])arm[key]=null;
      }
    }
    return {bookmaker,...(bookmaker==='Winamax'?{reports:winamaxReports}:{}),...all,market_verified:qualified,market_unverified:unverified,
      exclusions:excluded.results.filter(r=>r.bookmaker===bookmaker).map(({reason,count})=>({reason,count})),
      verified_pretip:proof.results.find(r=>r.bookmaker===bookmaker)?.verified_pretip??0,
      recent:recent.results.filter(r=>r.bookmaker===bookmaker).map(evidence)};
  });
  return {simulation_only:true,model_version:PLAYER_PRICE_PROTOCOL.id,activated_at:protocol.results[0]?.activated_at??null,
    coverage:{from,to,as_of:new Date(now).toISOString(),games:coverage.results},
    stake_units:1,min_expected_return:PLAYER_PRICE_PROTOCOL.min_expected_return,bookmakers};
}
