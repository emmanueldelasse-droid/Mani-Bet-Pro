import test from 'node:test';
import assert from 'node:assert/strict';
import {d1,g,tip,h,iso,fixture} from './study-journey-fixture.mjs';
import {savePublishedForecast} from '../published-forecasts.mjs';
import {resumeReportOdds} from '../odds-feed.mjs';
import {handleResearchQueue} from '../study-runtime.mjs';
import {readReportPlayerCoverage} from '../research-player-coverage.mjs';

const book='https://www.winamax.fr/paris-sportifs/match/123456/';
function report(asOf){
  const at=iso(asOf-10000);
  return {schema_version:'max-research-v1',match_id:g.id,generated_at:iso(asOf-5000),
    sources:[{kind:'MARKET',url:book,checked_at:at}],
    verified_sportsbook_quotes:[{bookmaker:'Winamax',market:'PLAYER_POINTS_OT',period:'FULL_GAME_OT',match_id:g.id,
      home_team_id:g.home.id,away_team_id:g.away.id,event_start:g.start,observed_at:at,source_url:book,verified:true,
      team_id:'10',player_id:'1001',player_name:'Joueur 10 1',
      sides:[{side:'OVER',line:18.5,decimal_odds:1.88},{side:'UNDER',line:18.5,decimal_odds:1.92}]}]};
}
function prepare(t){
  const start=tip-h,ctx=fixture();
  t.mock.timers.enable({apis:['Date'],now:start-60000});
  const db=d1(),team=new Map(ctx.rosters).get('10');
  const kv=new Map();
  const env={MAX_JOURNAL:db,MAX_STATE:{
    get:async key=>key==='max:roster:10'?team:kv.get(key)??null,
    put:async(key,value)=>kv.set(key,JSON.parse(value))
  }};
  const publish=()=>savePublishedForecast(db,g,iso(start-60000),{...g,checked_at:iso(start-60000),independent_analysis:{advanced:{
    player_points:{home:{players:[{id:'1001',name:'Joueur 10 1',predicted_points_if_active:24,projected_minutes_if_active:30}]},
      away:{players:[]}}}}});
  const insert=r=>db.prepare('INSERT INTO macfly_inbox(report_json) VALUES(?)').bind(JSON.stringify(r)).run();
  const clock=ms=>t.mock.timers.setTime(ms);
  return {env,db,start,publish,insert,clock};
}
test('a report-only Winamax pair survives missing editorial context, repeated notifications and independent proof checks',async t=>{
  const {env,db,start,publish,insert,clock}=prepare(t);
  await publish();clock(start);
  const r=report(start);insert(r);
  const packet={messages:[{body:{match_id:g.id,generated_at:r.generated_at},ack(){},retry(){assert.fail('complete pair should not retry');}}]};
  let coverage=await readReportPlayerCoverage(db);
  assert.equal(coverage.reported_pairs,1);assert.equal(coverage.pairs_without_quote_receipts,1);
  await handleResearchQueue(packet,env,()=>null);
  const result=()=>db.prepare('SELECT id,side,received_at,observed_at FROM odds_study_quotes ORDER BY id').all().results;
  const first=result();
  assert.equal(first.length,2);assert.ok(first.every(q=>q.observed_at===iso(start-10000)&&q.received_at===iso(start)&&q.received_at<g.start));
  clock(start+1000);
  await handleResearchQueue(packet,env,()=>null);await resumeReportOdds(env);
  assert.deepEqual(result(),first);
  coverage=await readReportPlayerCoverage(db);
  assert.equal(coverage.reports_received,1);assert.equal(coverage.reported_pairs,1);
  assert.equal(coverage.pairs_with_quote_receipts,1);assert.equal(coverage.pairs_without_quote_receipts,0);
  const other=report(start+1000);other.verified_sportsbook_quotes[0].sides[0].decimal_odds=2.6;
  other.verified_sportsbook_quotes[0].observed_at=r.verified_sportsbook_quotes[0].observed_at;
  other.sources[0].checked_at=r.sources[0].checked_at;insert(other);
  const mixed=await readReportPlayerCoverage(db);assert.equal(mixed.reported_pairs,2);assert.equal(mixed.pairs_with_quote_receipts,1);
});
test('reconciliation after a missed notification stages fresh reports, never expired or post-tip prices',async t=>{
  const {env,db,start,publish,insert,clock}=prepare(t);
  await publish();clock(start);const good=report(start);insert(good);
  const stale=report(start-h-60000);insert(stale);
  await resumeReportOdds(env);
  assert.equal(db.prepare('SELECT count(*) n FROM odds_study_quotes').first('n'),2);
  clock(tip);const late=report(tip);insert(late);
  await resumeReportOdds(env);
  assert.equal(db.prepare('SELECT count(*) n FROM odds_study_quotes').first('n'),2);
  assert.equal((await readReportPlayerCoverage(db)).pairs_without_quote_receipts,2);
});
test('the ordinary cycle queues a bounded reconciliation and a transient missing roster is retried before tip',async t=>{
  const {env,db,start,publish,insert,clock}=prepare(t);
  await publish();clock(start);const r=report(start);insert(r);
  const messages=[];env.MAX_RESEARCH_QUEUE={send:async(body,settings)=>messages.push({body,settings})};
  env.MAX_STATE={get:async()=>null};
  await resumeReportOdds(env);
  assert.deepEqual(messages.map(x=>x.body),[{type:'resume_report_odds',after_id:0}]);
  await handleResearchQueue({messages:[{body:messages[0].body,ack(){}}]},env,()=>null);
  assert.deepEqual(messages[1],{body:{match_id:g.id,generated_at:r.generated_at},settings:{delaySeconds:30}});
  let delay,ack=0;
  const queued={messages:[{body:messages[1].body,retry(s){delay=s.delaySeconds},ack(){ack++;}}]};
  await handleResearchQueue(queued,env,()=>null);assert.equal(delay,30);assert.equal(ack,0);
  clock(tip);await handleResearchQueue(queued,env,()=>null);assert.equal(ack,1);
  assert.equal((await readReportPlayerCoverage(db)).pairs_without_quote_receipts,1);
});
test('the 15-minute production entrypoint screens rejected reports once and recovers a lost intake message without reading sports',async t=>{
  const {default:worker}=await import('../quality-worker.mjs');
  const {env,db,start,publish,insert,clock}=prepare(t);
  const edition=await publish();clock(start);
  db.prepare("INSERT INTO player_odds_windows(match_id,tip,edition_id,status) VALUES(?,?,?,'DONE')").bind(g.id,g.start,edition.id).run();
  const conf=await import('node:fs/promises').then(fs=>fs.readFile(new URL('../wrangler.json',import.meta.url),'utf8'));
  const cron=JSON.parse(conf).triggers.crons.find(c=>c==='7,22,37,52 * * * *');assert.ok(cron);
  const rejected=report(start);rejected.verified_sportsbook_quotes[0].sides.pop();insert(rejected);
  const sent=[];
  env.MAX_RESEARCH_QUEUE={send:async body=>sent.push(body),sendBatch:async list=>sent.push(...list.map(x=>x.body))};
  t.mock.method(globalThis,'fetch',async()=>assert.fail('the reconciliation cron cannot fetch sports data'));
  const scheduled=()=>worker.scheduled({cron,scheduledTime:Date.now()},env);
  const process=async body=>worker.queue({messages:[{body,ack(){},retry(){assert.fail('unexpected retry');}}]},env);
  await scheduled();assert.equal(sent[0].type,'resume_report_odds');
  await process(sent.shift());await scheduled();assert.deepEqual(sent,[]);
  assert.equal(db.prepare('SELECT reason FROM macfly_odds_report_checks').first('reason'),'NO_VERIFIED_PAIR');
  // Drop both the editorial notification and the first downstream intake notification.
  clock(start+1000);const good=report(start+1000);insert(good);
  await scheduled();await process(sent.shift());
  const lost=sent.shift();assert.equal(lost.type,'seal_observed_odds');
  clock(start+20*60000);await scheduled();assert.deepEqual(sent,[lost]);
  // Exhaust the ordinary retries: definitive failures stay terminal, while a
  // specifically evidenced database timeout gets one bounded extra attempt.
  sent.shift();
  db.prepare("UPDATE odds_intake SET status='ISSUE',attempts=4,reason='INVALID_QUOTE_SOURCE_OR_MARKET' WHERE id=?").bind(lost.id).run();
  await scheduled();assert.deepEqual(sent,[]);
  db.prepare("UPDATE odds_intake SET reason='D1_ERROR: database temporarily unavailable' WHERE id=?").bind(lost.id).run();
  await scheduled();assert.deepEqual(sent,[{type:'retry_transient_report_intake',id:lost.id}]);
  await process(sent.shift());await scheduled();assert.deepEqual(sent,[]);
  assert.equal(db.prepare('SELECT attempts FROM odds_intake WHERE id=?').bind(lost.id).first('attempts'),5);
  assert.equal((await readReportPlayerCoverage(db)).pairs_with_quote_receipts,1);
  const health=async()=>(await (await worker.fetch(new Request('https://unit.test/api/health'),env)).json()).player_price_maintenance;
  const check=await health();assert.equal(check.status,'OK');assert.equal(check.stale,false);
  assert.equal(check.report_prices.notifications_sent,0);assert.equal(check.player_windows.windows_checked,0);
  clock(start+51*60000);assert.equal((await health()).stale,true);
  const native=db.prepare;db.prepare=sql=>{if(sql.includes('FROM macfly_inbox i WHERE i.id'))throw Error('test report outage');return native(sql);};
  await assert.rejects(scheduled,/test report outage/);
  const failed=await health();assert.equal(failed.status,'ERROR');assert.equal(failed.report_prices.status,'ERROR');
  assert.equal(failed.player_windows.status,'OK');
});
