import test from 'node:test';
import assert from 'node:assert/strict';
import {d1,g,h,iso,tip} from './study-journey-fixture.mjs';
import {savePublishedForecast} from '../published-forecasts.mjs';
import {recordQuotedDecisionsWithReceipt} from '../odds-study.mjs';

function card(points=20,start=tip){
  return {...g,start:iso(start),checked_at:iso(Date.now()),independent_analysis:{advanced:{
    player_points:{home:{players:[{id:'1001',name:'Joueur',predicted_points_if_active:points,minutes_if_active:32}]},away:{players:[]}}
  }}};
}
function pair(game){
  return ['OVER','UNDER'].map(side=>({match_id:game.id,home_team_id:game.home.id,away_team_id:game.away.id,
    event_start:game.start,market:'PLAYER_POINTS_OT',period:'FULL_GAME_OT',bookmaker:'DraftKings',source:'MACFLY',
    source_url:'https://sportsbook.draftkings.com/event/12345678',observed_at:iso(Date.now()),
    player_id:'1001',team_id:game.home.id,line:18.5,side,decimal_odds:1.9}));
}
const seal=(db,e,q)=>recordQuotedDecisionsWithReceipt(db,e,q);
const count=(db,table)=>db.prepare('SELECT count(*) n FROM '+table).first('n');
const payload=receipt=>JSON.parse(receipt.decisions[0].payload);

test('a transient history read does not become an immutable strategic pass; the original pair retries once',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),c=card(),e=await savePublishedForecast(db,c,iso(Date.now()),c),raw=pair(c);
  const original=db.prepare;
  db.prepare=sql=>{
    if(sql.includes('candidates AS MATERIALIZED'))throw Error('D1 temporary quota');
    return original(sql);
  };
  await assert.rejects(seal(db,e,raw),/PLAYER_PRICE_HISTORY_READ_FAILED.*quota/);
  assert.equal(count(db,'odds_study_quotes'),2);
  assert.equal(count(db,'odds_study_decisions'),0);
  db.prepare=original;
  t.mock.timers.setTime(Date.now()+9000);
  const result=await seal(db,e,raw);
  assert.equal(result.receipt.complete,true);
  assert.equal(result.decisions.length,1);
  assert.equal(payload(result).player_price_variant.reason,'INSUFFICIENT_HISTORY');
  assert.equal(count(db,'odds_study_quotes'),2);
  assert.equal((await seal(db,e,raw)).decisions[0].id,result.decisions[0].id);
});

test('same-start edition changes keep the quote receipts and use the newer published projection for both arms',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),before=card(20),old=await savePublishedForecast(db,before,iso(Date.now()),before),raw=pair(before);
  t.mock.timers.setTime(Date.now()+2000);
  const after=card(24),next=await savePublishedForecast(db,after,iso(Date.now()),after);
  const result=await seal(db,old,raw),d=payload(result);
  assert.equal(d.edition_id,next.id);
  assert.equal(d.projection,24);
  assert.equal(d.player_price_variant.projected_minutes,32);
  assert.equal(d.player_price_variant.over_quote_edition_id,old.id);
  assert.equal(d.player_price_variant.under_quote_edition_id,old.id);
});

test('a pair cannot migrate to a rescheduled fixture, even if its old receipt is still fresh',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-6.1*h});
  const db=d1(),oldCard=card(),old=await savePublishedForecast(db,oldCard,iso(Date.now()),oldCard);
  const archived=await seal(db,old,pair(oldCard));
  assert.equal(archived.receipt.stored_count,2);assert.equal(archived.decisions.length,0);
  t.mock.timers.setTime(Date.now()+15*60000);
  const after=card(21,tip+h/12),next=await savePublishedForecast(db,after,iso(Date.now()),after);
  assert.equal((await seal(db,next,[])).decisions.length,0);
  assert.equal((await seal(db,old,[])).receipt.reason,'SCHEDULE_SUPERSEDED');
  assert.equal((await seal(db,next,pair(after))).decisions.length,1);
});

test('source freshness is checked at the actual decision, and a future projection is unavailable to both arms',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),c=card();
  c.independent_analysis.advanced.forecast_calculated_at=iso(Date.now()+h);
  const e=await savePublishedForecast(db,c,iso(Date.now()),c);
  const lines=pair(c).map(q=>({...q,source:'LineSmart',source_url:'https://linesmart.app/nba/props/joueur/',
    provider_updated_at:iso(Date.now()-59*60000)}));
  t.mock.timers.setTime(Date.now()+2*60000);
  const older=await seal(db,e,lines);assert.equal(older.receipt.stored_count,2);assert.equal(older.decisions.length,0);
  const fresh=await seal(db,e,pair(c)),d=payload(fresh);
  assert.equal(d.reason,'FORECAST_UNAVAILABLE');assert.equal(d.player_price_variant.reason,'FORECAST_UNAVAILABLE');
  assert.equal(d.selected,false);assert.equal(d.player_price_variant.selected,false);
});

test('invalid player lines and discrepant teams cannot contribute an unmatched reference selection',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),c=card(27),e=await savePublishedForecast(db,c,iso(Date.now()),c);
  for(const line of [-1,.25]){
    const invalid=await seal(db,e,pair(c).map(q=>({...q,line})));
    assert.equal(invalid.receipt.stored_count,0);assert.equal(invalid.decisions.length,0);
  }
  const split=pair(c);split[1].team_id=c.away.id;
  const d=payload(await seal(db,e,split));
  assert.equal(d.selected,false);assert.equal(d.player_price_exclusion.reason,'PLAYER_TEAM_MISMATCH');
});

test('LineSmart quotes retain the observed market section without replacing the bookmaker line or inventing evidence on replay',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),c=card(20),e=await savePublishedForecast(db,c,iso(Date.now()),c);
  const prices=pair(c).map(q=>({...q,source:'LineSmart',source_url:'https://linesmart.app/nba/props/joueur/',provider_updated_at:q.observed_at,
    market_parser_version:'linesmart-player-points-section-v2',market_card_label:'Points',market_card_line:20.5}));
  const r=await seal(db,e,prices);
  const original=JSON.parse(db.prepare('SELECT payload FROM odds_study_quotes WHERE id=?').bind(r.receipt.quotes[0].quote_id).first('payload'));
  assert.equal(original.market_parser_version,'linesmart-player-points-section-v2');
  assert.equal(original.market_card_label,'Points');assert.equal(original.market_card_line,20.5);
  assert.equal(original.line,18.5);assert.equal(payload(r).player_price_variant.line,18.5);
  t.mock.timers.setTime(Date.now()+1000);
  const old=prices.map(({market_parser_version,market_card_label,market_card_line,...q})=>({...q,observed_at:iso(Date.now())}));
  const replay=await seal(db,e,old);
  const source=JSON.parse(db.prepare('SELECT payload FROM odds_study_quotes WHERE id=?').bind(replay.receipt.quotes[0].quote_id).first('payload'));
  assert.equal(Object.hasOwn(source,'market_parser_version'),false);
});
