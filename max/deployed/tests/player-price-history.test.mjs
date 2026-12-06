import test from 'node:test';
import assert from 'node:assert/strict';
import {d1,g,h,iso,tip} from './study-journey-fixture.mjs';
import {savePublishedForecast} from '../published-forecasts.mjs';
import {recordQuotedDecisionsWithReceipt} from '../odds-study.mjs';
import {assessPublished} from '../published-evaluation.mjs';
import {readPlayerPriceHistory} from '../player-price-history.mjs';

test('history follows the forecast actually used for the decision, including legacy minutes and played zero scores',async t=>{
  const before=tip-2*h;
  t.mock.timers.enable({apis:['Date'],now:before});
  const db=d1(), cases=[
    {game:'901818201',studyGame:'999999999',studyAt:before,expectedMinutes:32},
    {game:'901818202',studyGame:'901818202',studyAt:before+h,expectedMinutes:32},
    {game:'901818203',studyGame:'901818203',studyAt:before-h,expectedMinutes:12}
  ];
  const players=(minutes,key)=>({home:{players:[{id:'1001',name:'Player',points_if_active:17,[key]:minutes},
      {id:'1002',name:'DNP',points_if_active:14,minutes_if_active:20}]},away:{players:[]}});
  const games=[];
  for(const c of cases){
    const game={...g,id:c.game,checked_at:iso(before)};
    const card={...game,independent_analysis:{advanced:{player_points:players(32,'minutes_if_active')}},study:{pair:{primary:{
      game_id:c.studyGame,at:iso(c.studyAt),player_points:players(12,'projected_minutes_if_active')}}}};
    const edition=await savePublishedForecast(db,game,iso(before),card);
    const quotes=['1001','1002'].flatMap(player=>['OVER','UNDER'].map(side=>({
      bookmaker:'Winamax',source:'MACFLY',period:'FULL_GAME_OT',market:'PLAYER_POINTS_OT',
      match_id:game.id,event_start:game.start,home_team_id:g.home.id,away_team_id:g.away.id,team_id:g.home.id,
      player_id:player,source_url:'https://www.winamax.fr/paris-sportifs/match/876543',
      observed_at:iso(before),line:16.5,side,decimal_odds:1.9})));
    const write=await recordQuotedDecisionsWithReceipt(db,edition,quotes);
    assert.equal(write.decisions.length,2);
    games.push(game);
  }
  t.mock.timers.setTime(tip+3*h);
  const at=iso(Date.now());
  for(const game of games){
    const final={...game,status:'STATUS_FINAL',fetched_at:at,home:{...g.home,score:105},away:{...g.away,score:101}};
    const box={game_id:game.id,start:game.start,fetched_at:at,teams:{
      [g.home.id]:{totals:{points:105},players:[{id:'1001',minutes:7,points:0}],did_not_play:[{id:'1002',reason:'DNP'}]},
      [g.away.id]:{totals:{points:101},players:[]}}};
    await assessPublished(db,final,box,at);
  }
  const run=when=>readPlayerPriceHistory(db,when,'999999995');
  assert.equal((await run(at)).length,0,'a result recorded exactly at the information cutoff is unavailable');
  const actual=await run(iso(Date.now()+1));
  assert.deepEqual(actual.map(r=>[r.match_id,r.player_id,r.projected_minutes,r.actual_points]),
    cases.map(c=>[c.game,'1001',c.expectedMinutes,0]));
});
