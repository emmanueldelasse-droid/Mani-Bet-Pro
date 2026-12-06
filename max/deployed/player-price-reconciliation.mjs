import {settleQuotedDecisions} from './odds-study.mjs';

const day=86400000;
const selections=`d.market='PLAYER_POINTS_OT' AND json_type(d.payload,'$.player_price_variant')='object'
  AND (json_extract(d.payload,'$.selected')=1 OR json_extract(d.payload,'$.player_price_variant.selected')=1)`;
const missingBaseline=`d.market='PLAYER_POINTS_OT' AND json_extract(d.payload,'$.selected')=1
  AND NOT EXISTS(SELECT 1 FROM odds_study_settlements r WHERE r.decision_id=d.id)`;
const missingVariant=`json_extract(d.payload,'$.player_price_variant.selected')=1
  AND NOT EXISTS(SELECT 1 FROM player_price_settlements r WHERE r.decision_id=d.id)`;

// Use pairs even when only the challenger selected. An outstanding price remains
// attached to the original tip if a game is postponed.
export async function readPairedBoxNeeds(db,from,until){
  const rows=await db.prepare(`SELECT DISTINCT d.match_id,p.tip,d.subject,json_extract(d.payload,'$.team_id') team_id
    FROM odds_study_decisions d JOIN published_forecasts p ON p.id=d.edition_id
    WHERE p.tip BETWEEN ? AND ? AND ((${selections} AND p.tip>=?) OR (${missingBaseline}) OR (${missingVariant}))`)
    .bind(from,until,new Date(Date.parse(until)-7*day).toISOString()).all();
  const byGame=new Map();
  for(const row of rows.results){
    const key=row.match_id+'/'+row.tip;
    if(!byGame.has(key))byGame.set(key,[]);
    byGame.get(key).push(row);
  }
  return byGame;
}

export function pairedBoxPriority(game,box,selected,now){
  if(!selected?.length)return 0;
  if(!box)return 3;
  const tip=Date.parse(game.start),last=Date.parse(box.fetched_at),age=now-tip;
  const complete=Number.isFinite(last) && last>tip && box.start===game.start && Boolean(box.source_url) &&
    ['home','away'].every(s=>box.teams?.[game[s].id]?.totals?.points===game[s].score) &&
    selected.every(({team_id,subject})=>{
      const team=box.teams?.[team_id];
      return team?.players?.some(p=>String(p.id)===subject && p.minutes>0 && Number.isInteger(p.points) && p.points>=0)
        ||team?.did_not_play?.some(p=>String(p.id)===subject);
    });
  // Missing player rows / partial totals warrant another fetch. Space requests
  // for a persistently unavailable row instead of monopolising collection.
  if(!complete)return !Number.isFinite(last)||now-last>=(age<7*day?day/4:7*day)?3:0;
  const checkpoint=age>=3*day?tip+3*day:age>=day?tip+day:0;
  return last<checkpoint?2:0;
}

// A collector can stop after journaling a final/box and before grading it.
// Resume from those immutable receipts even when ESPN or KV is unavailable.
// The checkpoint only advances after both arms' settlement writes have succeeded.
export async function reconcilePairedResults(db,asOf){
  const store=db.withSession?db.withSession('first-primary'):db;
  const rows=await store.prepare(`WITH paired AS (
    SELECT DISTINCT d.match_id,p.tip FROM odds_study_decisions d JOIN published_forecasts p ON p.id=d.edition_id
    WHERE ((${selections}) OR (${missingBaseline})) AND p.tip<?1
  ) SELECT p.match_id,p.tip,f.id final_id,b.id box_id,f.observed_at final_at,b.observed_at box_at,
    f.payload game_json,b.payload box_json FROM paired p
    JOIN published_final_observations f ON f.id=(SELECT id FROM published_final_observations o
      WHERE o.match_id=p.match_id AND o.tip=p.tip AND o.kind='FINAL' AND o.recorded_at<=?1 ORDER BY o.observed_at DESC LIMIT 1)
    JOIN published_final_observations b ON b.id=(SELECT id FROM published_final_observations o
      WHERE o.match_id=p.match_id AND o.tip=p.tip AND o.kind='BOX' AND o.recorded_at<=?1 ORDER BY o.observed_at DESC LIMIT 1)
    LEFT JOIN player_price_result_checks c ON c.match_id=p.match_id AND c.tip=p.tip
    WHERE c.final_id IS NOT f.id OR c.box_id IS NOT b.id
    ORDER BY p.tip,p.match_id LIMIT 12`).bind(asOf).all();
  const failed=[];
  for(const row of rows.results){
    try{
      await gradeReceipt(store,row,asOf);
    }catch(error){failed.push(row.match_id+': '+String(error?.message??error).slice(0,100));}
  }
  if(failed.length)throw Error('Result replay failed: '+failed.join(', '));
  return rows.results.length;
}

async function gradeReceipt(store,row,asOf){
  const game={...JSON.parse(row.game_json),fetched_at:row.final_at},proof=JSON.parse(row.box_json);
  // Taking the latest two observations independently is only valid when
  // both describe the same teams and the exact same final score.
  if(String(game.id)===row.match_id && game.start===row.tip && ['home','away'].every(s=>
    String(game[s].id)===proof[s+'_id'] && game[s].score===proof.final_score?.[s])){
    const box={...proof,game_id:row.match_id,start:row.tip,fetched_at:row.box_at};
    await settleQuotedDecisions(store,game,box,asOf);
  }
  await store.prepare(`INSERT INTO player_price_result_checks(match_id,tip,final_id,box_id) VALUES(?,?,?,?)
    ON CONFLICT(match_id,tip) DO UPDATE SET final_id=excluded.final_id,box_id=excluded.box_id
    WHERE excluded.final_id>=player_price_result_checks.final_id AND excluded.box_id>=player_price_result_checks.box_id`)
    .bind(row.match_id,row.tip,row.final_id,row.box_id).run();
}
