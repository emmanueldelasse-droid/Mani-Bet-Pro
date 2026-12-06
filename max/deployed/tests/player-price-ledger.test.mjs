import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {d1,g,h,iso,tip} from './study-journey-fixture.mjs';
import {savePublishedForecast} from '../published-forecasts.mjs';
import {recordQuotedDecisionsWithReceipt,settleQuotedDecisions} from '../odds-study.mjs';
import {readPlayerPriceHistory} from '../player-price-history.mjs';
import {PLAYER_PRICE_PROTOCOL} from '../player-price-model.mjs';
import {assessPublished} from '../published-evaluation.mjs';
import {pairedBoxPriority,readPairedBoxNeeds,reconcilePairedResults} from '../player-price-reconciliation.mjs';

const day=24*h;
function fixture(id,start,ratings){
  const game={...g,id:String(id),start:iso(start),checked_at:iso(Date.now())};
  const players=ratings.map((points,i)=>({id:String(1001+i),name:'Joueur '+i,team_id:g.home.id,
    predicted_points_if_active:points,projected_minutes_if_active:30}));
  const card={...game,independent_analysis:{advanced:{player_points:{home:{players},away:{players:[]}}}}};
  return {game,card,players};
}
function offers(f,player,line,bookmaker='DraftKings'){
  return ['OVER','UNDER'].map(side=>({match_id:f.game.id,home_team_id:g.home.id,away_team_id:g.away.id,
    event_start:f.game.start,period:'FULL_GAME_OT',bookmaker,source:'MACFLY',
    source_url:bookmaker==='Winamax'?'https://www.winamax.fr/paris-sportifs/match/876543':'https://sportsbook.draftkings.com/event/12345678',
    player_id:player.id,team_id:player.team_id,market:'PLAYER_POINTS_OT',observed_at:iso(Date.now()),
    side,line,decimal_odds:1.9}));
}
function boxResult(f,points){
  const at=iso(Date.now()),final={...f.game,status:'STATUS_FINAL',fetched_at:at,
    home:{...g.home,score:111},away:{...g.away,score:108}};
  const box={game_id:f.game.id,start:f.game.start,fetched_at:at,source_url:'https://www.espn.com/nba/boxscore/_/gameId/'+f.game.id,
    teams:{[g.home.id]:{totals:{points:111},players:f.players.flatMap((p,i)=>points[i]!=null?[{id:p.id,points:points[i],minutes:31}]:[]),
      did_not_play:f.players.filter((p,i)=>points[i]==null).map(p=>({id:p.id}))},[g.away.id]:{totals:{points:108},players:[]}}};
  return {box,final};
}
function sealObservations(db,f,r){
  const write=db.prepare('INSERT INTO published_final_observations(match_id,tip,kind,observed_at,payload) VALUES(?,?,?,?,?)');
  write.bind(f.game.id,f.game.start,'FINAL',r.final.fetched_at,JSON.stringify(r.final)).run();
  write.bind(f.game.id,f.game.start,'BOX',r.box.fetched_at,JSON.stringify({teams:r.box.teams,home_id:g.home.id,away_id:g.away.id,
    final_score:{home:111,away:108}})).run();
}
test('prospective paired admission, same price/edition, rejected offers, independent grading and as-of correction',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-16*day});
  const db=d1(),move=n=>t.mock.timers.setTime(n);
  assert.deepEqual(JSON.parse(db.prepare('SELECT parameters FROM player_price_protocol').first('parameters')),PLAYER_PRICE_PROTOCOL);
  // Ten previous games with six actually played projections; a duplicate bookmaker
  // is deliberately present and cannot make a seventh sample for the first game.
  let past,recorded;
  for(let n=0;n<10;n++){
    const start=tip-(11-n)*day;move(start-2*h);
    past=fixture(910011200+n,start,[20,20,20,20,20,20]);
    const e=await savePublishedForecast(db,past.game,iso(Date.now()),past.card);
    const q=past.players.flatMap(p=>offers(past,p,20));
    if(n===0)q.push(...offers(past,past.players[0],20,'Winamax'));
    await recordQuotedDecisionsWithReceipt(db,e,q);
    move(start+3*h);recorded=boxResult(past,past.players.map(()=>11));sealObservations(db,past,recorded);
  }
  const known=iso(Date.now()+1),old=await readPlayerPriceHistory(db,known,'910019999');
  assert.equal(old.length,60);assert.ok(old.every(r=>r.actual_points===11 && r.projected_minutes===30));
  move(Date.now()+1000);
  const corrected=boxResult(past,[28,11,11,11,11,11]);sealObservations(db,past,corrected);
  assert.equal((await readPlayerPriceHistory(db,known,'910019999')).filter(r=>r.actual_points===28).length,0);
  assert.equal((await readPlayerPriceHistory(db,iso(Date.now()+1),'910019999')).filter(r=>r.actual_points===28).length,1);
  // Publish a target with both a baseline opposite choice and a true NO_DIRECTION pass.
  move(tip-2*h);const f=fixture(910019999,tip,[23.1,20,20,20,20,20]);
  const e=await savePublishedForecast(db,f.game,iso(Date.now()),f.card);
  const q=f.players.slice(0,3).flatMap((p,i)=>offers(f,p,i===0?21:20));
  q.push(...offers(f,f.players[0],21,'Winamax'));
  // An OVER-only DNP rule cannot also settle the opposite UNDER as a refund.
  Object.assign(q.find(o=>o.player_id==='1003'&&o.side==='OVER'),{dnp_rule:'VOID',rules_source_url:'https://sportsbook.draftkings.com/help/sport-rules/basketball'});
  const twoGroups=[...offers(f,f.players[3],21),...offers(f,f.players[3],22)];
  const mixedTeams=offers(f,f.players[4],20);mixedTeams[1].team_id=g.away.id;
  q.push(...twoGroups,...mixedTeams);
  const read=async()=>await recordQuotedDecisionsWithReceipt(db,e,q);
  const first=await read();assert.equal(first.receipt.complete,true);
  const bets=first.decisions.map(row=>({id:row.id,at:row.decided_at,d:JSON.parse(row.payload)}));
  const take=(id,b='DraftKings')=>bets.find(r=>r.d.player_id===String(id)&&r.d.bookmaker===b);
  const one=take(1001),two=take(1002),dnp=take(1003),winamax=take(1001,'Winamax');
  assert.equal(one.d.side,'OVER');assert.equal(one.d.selected,true);
  assert.equal(two.d.selected,false);assert.equal(two.d.reason,'NO_DIRECTION');
  assert.equal(dnp.d.player_price_variant.dnp_rule,null);
  for(const entry of [one,two,dnp,winamax]){
    const v=entry.d.player_price_variant;
    assert.equal(v.selected,true);assert.equal(v.side,'UNDER');assert.equal(v.decimal_odds,1.9);
    assert.ok(v.training.latest_available_at<v.information_at && v.information_at<=entry.at && entry.at<f.game.start);
    assert.equal(v.training.observations,60);assert.equal(v.training.matches,10);
    const stored=[v.over_quote_id,v.under_quote_id].map(id=>db.prepare('SELECT * FROM odds_study_quotes WHERE id=?').bind(id).first());
    assert.deepEqual(stored.map(x=>x.side),['OVER','UNDER']);
    assert.ok(stored.every(x=>x.bookmaker===entry.d.bookmaker&&x.edition_id===e.id&&x.decimal_odds===1.9&&x.received_at<=entry.at));
  }
  const forged=structuredClone(one.d);forged.player_price_variant.over_quote_id=winamax.d.player_price_variant.over_quote_id;
  assert.throws(()=>db.prepare('INSERT INTO odds_study_decisions(rule_id,edition_id,match_id,bookmaker,market,subject,payload) VALUES(?,?,?,?,?,?,?)')
    .bind('published-sportsbook-markets-v1',e.id,f.game.id,'DraftKings','PLAYER_POINTS_OT','1006',JSON.stringify(forged)).run(),/PLAYER_PRICE_INVALID_COMPARISON/);
  for(const excluded of [take(1004),take(1005)]){assert.ok(excluded.d.player_price_exclusion.reason);assert.equal(excluded.d.player_price_variant,undefined);}
  assert.deepEqual((await read()).decisions,first.decisions,'retries cannot alter the pair or produce a second wager');
  move(tip);const late=await recordQuotedDecisionsWithReceipt(db,e,offers(f,f.players[5],20));assert.equal(late.receipt.reason,'TIP_REACHED');
  move(tip+3*h);const r=boxResult(f,[18,20,null,null,null,null]);
  // A collection previously stopped after the durable observations but before the two settlements.
  await assessPublished(db,r.final,r.box);
  const prepareBeforeFailure=db.prepare;
  let injectFailure=true;
  db.prepare=sql=>{
    if(injectFailure && sql.includes('INSERT INTO player_price_settlements'))throw Error('interrupted settlement');
    return prepareBeforeFailure(sql);
  };
  await assert.rejects(reconcilePairedResults(db,iso(Date.now())),/interrupted settlement/);
  assert.equal(db.prepare('SELECT count(*) n FROM player_price_result_checks WHERE match_id=?').bind(f.game.id).first('n'),0);
  injectFailure=false;
  await reconcilePairedResults(db,iso(Date.now()));
  assert.equal(await reconcilePairedResults(db,iso(Date.now())),0);
  await settleQuotedDecisions(db,r.final,r.box);
  const pick=(table,id)=>db.prepare('SELECT status,net_units FROM '+table+' WHERE decision_id=? ORDER BY id DESC LIMIT 1').bind(id).first();
  assert.equal(pick('odds_study_settlements',one.id).status,'LOST');
  assert.equal(pick('player_price_settlements',one.id).status,'WON');
  assert.equal(pick('odds_study_settlements',two.id),null);
  assert.equal(pick('player_price_settlements',two.id).status,'PUSH');
  assert.equal(pick('player_price_settlements',dnp.id).status,'UNSETTLEABLE');
  assert.equal(pick('player_price_settlements',winamax.id).status,'WON');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_price_settlements').first('n'),4);
  move(tip+4*h);const revised=boxResult(f,[22,20,null,null,null,null]);
  await assessPublished(db,revised.final,revised.box);
  assert.equal(await reconcilePairedResults(db,iso(Date.now())),1);
  // A stale KV replica plus a fresh team-score fetch must not reverse the correction.
  move(tip+5*h);
  await settleQuotedDecisions(db,{...r.final,fetched_at:iso(Date.now())},r.box);
  assert.equal(await reconcilePairedResults(db,iso(Date.now())),0);
  const requested=await readPairedBoxNeeds(db,iso(tip-day),iso(Date.now()));
  assert.ok(requested.get(f.game.id+'/'+f.game.start).some(row=>row.subject==='1002'),'challenger-only picks require a verified box too');
  assert.equal(pick('player_price_settlements',one.id).status,'LOST');
  assert.equal(pick('odds_study_settlements',one.id).status,'WON');
});

test('the actual queued decision INSERT compiles under D1’s 100-level expression limit',async t=>{
  t.mock.timers.enable({apis:['Date'],now:tip-5*h});
  const db=d1(),prepare=db.prepare;
  let admissionSql;
  db.prepare=sql=>{
    if(sql.startsWith('INSERT INTO odds_study_decisions('))admissionSql=sql;
    return prepare(sql);
  };
  const f=fixture(910011800,tip,[21]);
  const e=await savePublishedForecast(db,f.game,iso(Date.now()),f.card);
  await recordQuotedDecisionsWithReceipt(db,e,offers(f,f.players[0],20.5));
  assert.ok(admissionSql,'captured the production admission statement');
  const schema=prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
    .all().results.map(row=>row.sql);
  // node:sqlite does not expose sqlite3_limit. Python's standard SQLite binding
  // lets us use exactly D1's limit, with the full schema and actual Worker SQL.
  const probe=spawnSync('python3',['-c',`
import json, sqlite3, sys
source = json.load(sys.stdin)
db = sqlite3.connect(':memory:')
if not hasattr(db, 'setlimit'):
    sys.exit(77)
db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 100)
for stmt in source['schema']:
    db.execute(stmt)
sql = source['sql']
db.execute('EXPLAIN ' + sql, [None] * sql.count('?')).fetchall()
`],{input:JSON.stringify({schema,sql:admissionSql}),encoding:'utf8'});
  if(probe.error?.code==='ENOENT'||probe.status===77)return t.skip('requires Python 3.11+ sqlite3.setlimit');
  assert.equal(probe.status,0,probe.stderr||probe.error?.message);
});

test('box collection rechecks incomplete player evidence and scheduled official corrections without repeated requests',()=>{
  const f=fixture(910011900,tip,[21]);
  const {final,box}=boxResult(f,[18]);
  box.fetched_at=iso(tip+2*h);
  const selected=[{subject:'1001',team_id:g.home.id}];
  assert.equal(pairedBoxPriority(final,null,selected,tip+3*h),3);
  assert.equal(pairedBoxPriority(final,box,selected,tip+3*h),0);
  assert.equal(pairedBoxPriority(final,box,selected,tip+26*h),2);
  box.fetched_at=iso(tip+26*h);
  assert.equal(pairedBoxPriority(final,box,selected,tip+50*h),0);
  assert.equal(pairedBoxPriority(final,box,selected,tip+74*h),2);
  box.fetched_at=iso(tip+74*h);
  assert.equal(pairedBoxPriority(final,box,selected,tip+100*h),0);
  const incomplete=structuredClone(box);incomplete.teams[g.home.id].totals.points--;
  assert.equal(pairedBoxPriority(final,incomplete,selected,tip+75*h),0);
  assert.equal(pairedBoxPriority(final,incomplete,selected,tip+81*h),3);
  assert.equal(pairedBoxPriority(final,incomplete,null,tip+81*h),0);
  const absent=structuredClone(box);absent.teams[g.home.id].players=[];
  assert.equal(pairedBoxPriority(final,absent,selected,tip+81*h),3);
});
