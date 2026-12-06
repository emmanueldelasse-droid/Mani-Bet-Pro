import test from 'node:test';
import assert from 'node:assert/strict';
import {d1,g,tip,h,iso} from './study-journey-fixture.mjs';
import {savePublishedForecast} from '../published-forecasts.mjs';
import {recordQuotedDecisions} from '../odds-study.mjs';
import {schedulePlayerOddsCoverage,processPlayerOddsCoverage,readPlayerOddsCoverage} from '../player-odds-coverage.mjs';

const fixture=g=>({...g,checked_at:iso(Date.now()),independent_analysis:{advanced:{forecast:{probability_home:.53,projected_score:{home:112,away:105}},
  player_points:{home:{players:Array.from({length:21},(_,i)=>({id:String(i+101),name:'Athlète '+i,team_id:g.home.id,predicted_points_if_active:32-i}))},away:{players:[]}}}}});
function quotes(g,p,at){
  return ['OVER','UNDER'].map(side=>({side,line:16.5,decimal_odds:1.91,observed_at:at,provider_updated_at:at,source:'LineSmart',
    source_url:'https://linesmart.app/nba/props/p-'+p.id+'/',bookmaker:'DraftKings',provider_id:'draftkings',match_id:g.id,event_start:g.start,
    home_team_id:g.home.id,away_team_id:g.away.id,team_id:p.team_id,player_id:p.id,period:'FULL_GAME_OT',market:'PLAYER_POINTS_OT',group_key:'line-1'}));
}
async function setup(t,now=tip-2*h){
  t.mock.timers.enable({apis:['Date'],now});
  const db=d1(),messages=[];
  const env={MAX_JOURNAL:db,MAX_RESEARCH_QUEUE:{send:async(body,opts)=>{messages.push({body,at:Date.now()+opts.delaySeconds*1000});}}};
  const game=fixture(g),edition=await savePublishedForecast(db,g,iso(Date.now()),game);
  return {db,env,game,edition,messages,async dispatch(options){
    messages.sort((a,b)=>a.at-b.at);const msg=messages.shift();assert.ok(msg);
    t.mock.timers.setTime(Math.max(msg.at,Date.now()));await processPlayerOddsCoverage(env,msg.body,options);return msg.body;
  }};
}
function options({size=18,failIndex=false,rateLimitAt=null,failProfile=false}={}){
  const calls=[],indexes=[];
  return {calls,indexes,fetchIndex:async game=>{
    indexes.push([game.id,Date.now()]);const players=game.independent_analysis.advanced.player_points.home.players.slice(0,size);
    return {status:failIndex?'UNAVAILABLE':'INDEXED',source_url:'https://linesmart.app/test-index',observed_at:iso(Date.now()),
      players:failIndex?[]:players,listed_players:failIndex?0:players.length,reported_players:players.length,all_reported_players_scanned:!failIndex,http_status:failIndex?403:200};
  },fetchProfile:async(game,p)=>{
    const observed_at=iso(Date.now());calls.push([p.id,Date.now()]);
    const status=calls.length===rateLimitAt?'HTTP_429':failProfile?'HTTP_403':'OBSERVED';
    return {quotes:status==='OBSERVED'?quotes(game,p,observed_at):[],lookup:{status,observed_at,source_url:'https://linesmart.app/nba/props/p-'+p.id+'/',retry_after:'1500'}};
  }};
}

test('one real index and all 18 listed projected players, spaced, read back, one attempt despite replay and prior star coverage',async t=>{
  const {env,db,game,edition,messages,dispatch}=await setup(t),opt=options();
  const star=game.independent_analysis.advanced.player_points.home.players[0];
  await recordQuotedDecisions(db,edition,quotes(game,star,iso(Date.now())),iso(Date.now()));
  await schedulePlayerOddsCoverage(env,[g]);await schedulePlayerOddsCoverage(env,[g]);
  assert.equal(messages.filter(m=>!m.body.recovery).length,1);
  const old=await dispatch(opt);
  assert.equal(opt.indexes.length,1);assert.equal(opt.calls.length,3);
  await processPlayerOddsCoverage(env,old,opt);assert.equal(opt.calls.length,3);
  while(messages.length)await dispatch(opt);
  const result=await readPlayerOddsCoverage(db,g.id),w=result.windows[0];
  assert.equal(w.status,'DONE');assert.equal(w.mode,'LISTED_POINTS');assert.equal(w.projected_players,21);
  assert.equal(result.planned_players,18);assert.equal(result.observed_players,18);assert.equal(w.not_listed_players,3);
  assert.equal(opt.calls.length,17);assert.equal(new Set(opt.calls.map(r=>r[0])).size,17);assert.ok(!opt.calls.some(r=>r[0]===star.id));
  assert.deepEqual([...new Set(opt.calls.map(r=>r[1]))].map((v,i)=>v-opt.indexes[0][1]),[0,35000,70000,105000,140000]);
  assert.equal(result.attempted_players,18);assert.equal(result.window_from,null);
  t.mock.timers.setTime(tip+96*h);assert.equal((await readPlayerOddsCoverage(db)).windows.length,0);
  assert.equal((await readPlayerOddsCoverage(db,g.id)).observed_players,18);
});

test('source denial makes only four priority candidates eligible; a 429 stops immediately and respects a 25-minute backoff',async t=>{
  const {db,env,messages,dispatch}=await setup(t),opt=options({failIndex:true,rateLimitAt:1,failProfile:true});
  await schedulePlayerOddsCoverage(env,[g]);const start=Date.now();
  await dispatch(opt);assert.equal(opt.calls.length,1);assert.equal(messages.find(m=>!m.body.recovery).at,start+25*60000);
  const paused=await readPlayerOddsCoverage(db,g.id);
  assert.equal(paused.backoff_until,iso(start+25*60000));assert.equal(paused.windows[0].index_http_status,403);
  assert.equal(paused.windows[0].outside_verified_index,17);assert.equal(paused.planned_players,4);
  while(messages.length)await dispatch(opt);
  assert.equal(opt.calls.filter(([id])=>id===opt.calls[0][0]).length,2);
  const report=await readPlayerOddsCoverage(db,g.id);assert.equal(report.refused_players,4);assert.equal(report.observed_players,0);
});

test('index 429 suspends all profile lookups, including another match, and pending jobs do not query a finished game',async t=>{
  const {db,env,messages,dispatch}=await setup(t,tip-90*1000),other={...g,id:'900000222'};
  await savePublishedForecast(db,other,iso(Date.now()),fixture(other));
  const opt=options();let count=0;
  opt.fetchIndex=async()=>{count++;return {status:'UNAVAILABLE',http_status:429,retry_after:'120',players:[],observed_at:iso(Date.now())};};
  await schedulePlayerOddsCoverage(env,[g,other]);
  while(messages.length)await dispatch(opt);
  assert.equal(count,1);assert.equal(opt.calls.length,0);const report=await readPlayerOddsCoverage(db);
  assert.equal(report.attempted_players,0);assert.ok(report.windows.every(w=>w.status==='EXPIRED'));
  assert.equal(report.windows.find(w=>w.match_id===g.id).index_status,'HTTP_429');
});

test('an interrupted HTTP reservation is traced once and the delayed retry resumes on a different player',async t=>{
  const {env,db,messages,dispatch}=await setup(t),opt=options({size:5,failProfile:true});
  await schedulePlayerOddsCoverage(env,[g]);const first=messages.shift();const calls=[];
  const interrupted={...opt,fetchProfile:async(game,p)=>{calls.push(p.id);throw Error('PROCESS_STOPPED');}};
  await assert.rejects(processPlayerOddsCoverage(env,first.body,interrupted),/PROCESS_STOPPED/);
  await processPlayerOddsCoverage(env,first.body,opt);
  assert.equal(opt.calls.length,0);assert.equal(messages.filter(m=>!m.body.recovery).length,1);
  while(messages.length)await dispatch(opt);
  assert.equal(opt.calls.length,4);assert.ok(!opt.calls.some(c=>c[0]===calls[0]));
  assert.equal((await readPlayerOddsCoverage(db,g.id)).windows[0].attempts.find(a=>a.player_id===calls[0]).status,'INTERRUPTED');
});

test('partial names add only ranked fallback and there are no repeated source scans in a window',async t=>{
  const {db,env,game,messages,dispatch}=await setup(t,tip-7*h),opt=options({failProfile:true});
  await schedulePlayerOddsCoverage(env,[g]);assert.equal(messages[0].at,tip-6*h);
  assert.equal(opt.indexes.length,0);
  t.mock.timers.setTime(tip-5*h);
  const roster=game.independent_analysis.advanced.player_points.home.players;
  opt.fetchIndex=async()=>({status:'INDEXED',players:[roster[8]],all_reported_players_scanned:false,listed_players:3});
  await schedulePlayerOddsCoverage(env,[g]);while(messages.length)await dispatch(opt);
  const w=(await readPlayerOddsCoverage(db,g.id)).windows[0];
  assert.equal(w.mode,'PARTIAL_INDEX_PLUS_TOP4');assert.equal(w.planned_players,5);assert.equal(w.matched_listed_players,1);
  await schedulePlayerOddsCoverage(env,[g]);assert.equal(messages.length,0);
});

test('collector preplans the next horizon, survives a lost primary delivery and uses the latest published edition',async t=>{
  const {db,env,game,messages,dispatch}=await setup(t,tip-11*h);
  const {captureScheduledMarkets}=await import('../odds-feed.mjs');
  let earlyRequests=0;
  await captureScheduledMarkets(env,[g],async()=>{earlyRequests++;throw Error('EARLY_SOURCE_READ');});
  assert.equal(earlyRequests,0);
  assert.equal(messages.length,2);
  assert.equal(messages[0].at,tip-6*h);
  assert.equal(db.prepare('SELECT count(*) n FROM player_odds_tasks').first().n,0);
  const primary=messages.shift(); // Its native deliveries were exhausted before the Worker ran.
  const newer=structuredClone(game);
  t.mock.timers.setTime(tip-7*h);
  const roster=newer.independent_analysis.advanced.player_points.home.players;
  roster[0].id='99999';
  await savePublishedForecast(db,g,iso(Date.now()),newer);
  const opt=options({size:1});
  await processPlayerOddsCoverage(env,primary.body,opt); // An early replay must leave the source untouched.
  assert.equal(opt.indexes.length,0);assert.equal(opt.calls.length,0);
  messages.splice(messages.findIndex(m=>!m.body.recovery),1);
  while(messages.length)await dispatch(opt);
  assert.equal(opt.indexes.length,1);
  assert.equal(opt.calls.length,1);
  assert.equal(opt.calls[0][0],'99999');
  assert.ok(opt.calls[0][1]>=tip-6*h&&opt.calls[0][1]<tip);
  const w=(await readPlayerOddsCoverage(db,g.id)).windows[0];
  assert.equal(w.status,'DONE');
  assert.equal(w.observed_players,1);
  assert.equal(w.paired_players,1);
  assert.equal(w.observed_without_pair,0);
  assert.ok(w.attempts[0].paired_decision_id);
});

test('one transient profile outage retries once, respects the shared backoff and remains visible if still down',async t=>{
  const {db,env,messages,dispatch}=await setup(t),opt=options({size:1}),attempts=[];
  opt.fetchProfile=async()=>{
    attempts.push(Date.now());
    return {quotes:[],lookup:{status:'HTTP_503',observed_at:iso(Date.now()),retry_after:'954'}};
  };
  await schedulePlayerOddsCoverage(env,[g]);
  while(messages.length)await dispatch(opt);
  assert.equal(attempts.length,2);
  assert.ok(attempts[1]-attempts[0]>=954000);
  const w=(await readPlayerOddsCoverage(db,g.id)).windows[0];
  assert.equal(w.status,'DONE');assert.equal(w.unavailable_players,1);assert.equal(w.paired_players,0);
  assert.equal(w.attempts[0].status,'HTTP_503');
});

test('one temporary index refusal can recover its full list without prematurely spending the fallback budget',async t=>{
  const {db,env,messages,dispatch}=await setup(t),opt=options({size:7}),realIndex=opt.fetchIndex;
  let attempts=0,first;
  opt.fetchIndex=async game=>{
    if(++attempts===1){
      first=Date.now();
      return {status:'UNAVAILABLE',http_status:429,retry_after:'1500',players:[],observed_at:iso(first)};
    }
    assert.ok(Date.now()>=first+1500000);
    return realIndex(game);
  };
  await schedulePlayerOddsCoverage(env,[g]);await dispatch(opt);
  assert.equal(opt.calls.length,0);
  assert.equal((await readPlayerOddsCoverage(db,g.id)).windows[0].index_status,'RETRY_INDEX');
  while(messages.length)await dispatch(opt);
  const w=(await readPlayerOddsCoverage(db,g.id)).windows[0];
  assert.equal(w.mode,'LISTED_POINTS');assert.equal(w.paired_players,7);assert.equal(attempts,2);
});

test('coverage distinguishes prices saved from decisions paired to precisely those prices',async t=>{
  const {db,env,game,edition,messages,dispatch}=await setup(t),opt=options({size:1});
  const star=game.independent_analysis.advanced.player_points.home.players[0];
  await recordQuotedDecisions(db,edition,quotes(game,star,iso(Date.now())),iso(Date.now()));
  t.mock.timers.setTime(Date.now()+300000);
  await recordQuotedDecisions(db,edition,quotes(game,star,iso(Date.now())),iso(Date.now()));
  await schedulePlayerOddsCoverage(env,[g]);while(messages.length)await dispatch(opt);
  const w=(await readPlayerOddsCoverage(db,g.id)).windows[0];
  assert.equal(w.observed_players,1);assert.equal(w.paired_players,0);assert.equal(w.observed_without_pair,1);
  assert.ok(w.attempts[0].first_decision_id);assert.equal(w.attempts[0].paired_decision_id,null);
});

test('D1 maintenance re-arms lost work without the sports collector, without touching healthy or closed windows',async t=>{
  const {repairPlayerCoverageWindows}=await import('../player-odds-coverage.mjs');
  const {db,env,messages,dispatch}=await setup(t,tip-8*h);
  const later={...g,id:'900000558',start:iso(tip+9*h)};
  await savePublishedForecast(db,later,iso(Date.now()),fixture(later));
  await repairPlayerCoverageWindows(env);
  assert.equal(messages.filter(m=>!m.body.recovery).length,1);
  assert.equal(messages[0].at,tip-6*h);
  assert.equal((await repairPlayerCoverageWindows(env)).length,0);
  assert.equal(db.prepare('SELECT count(*) n FROM player_odds_windows').first().n,1);
  t.mock.timers.setTime(tip-6*h+60000);
  assert.equal((await repairPlayerCoverageWindows(env)).length,0);
  messages.length=0; // Both deliveries were lost before reserving any HTTP request.
  t.mock.timers.setTime(tip-6*h+5*60000);
  assert.equal((await repairPlayerCoverageWindows(env)).length,1);
  assert.equal((await repairPlayerCoverageWindows(env)).length,0);
  assert.equal(messages.filter(m=>!m.body.recovery).length,1);
  const opt=options({size:1});
  while(messages.length)await dispatch(opt);
  assert.equal(opt.indexes.length,1);assert.equal(opt.calls.length,1);
  assert.equal((await repairPlayerCoverageWindows(env)).length,0);
  assert.equal((await readPlayerOddsCoverage(db,g.id)).windows[0].paired_players,1);
});
