import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {playerPriceSummary} from '../player-price-summary.mjs';
import {PLAYER_PRICE_PROTOCOL} from '../player-price-model.mjs';

const version=PLAYER_PRICE_PROTOCOL.id,day='2030-12-01T',at=day+'12:00:00.000Z',tip=day+'18:00:00.000Z';
function fixture(){
  const raw=new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE macfly_inbox(id INTEGER,match_id TEXT,received_at TEXT,report_json TEXT);
    CREATE TABLE player_price_protocol(id TEXT,activated_at TEXT);
    CREATE TABLE odds_study_decisions(id INTEGER,bookmaker TEXT,match_id TEXT,edition_id INT,
      decided_at TEXT,payload TEXT,market TEXT);
    CREATE TABLE published_forecasts(id INT,published_at TEXT,tip TEXT,match_id TEXT,payload TEXT);
    CREATE TABLE published_forecast_heads(match_id TEXT,edition_id INT);
    CREATE TABLE player_odds_windows(match_id TEXT,tip TEXT,status TEXT);
    CREATE TABLE player_odds_tasks(match_id TEXT,tip TEXT,status TEXT);
    CREATE TABLE odds_study_quotes(id INT,observed_at TEXT,received_at TEXT,decimal_odds REAL,side TEXT,payload TEXT,bookmaker TEXT,match_id TEXT,subject TEXT,market TEXT,group_key TEXT);
    CREATE TABLE odds_study_settlements(id INTEGER,decision_id INT,settled_at TEXT,observed_at TEXT,status TEXT,net_units REAL);
    CREATE TABLE player_price_settlements(id INTEGER,decision_id INT,settled_at TEXT,observed_at TEXT,status TEXT,net_units REAL);`);
  raw.prepare('INSERT INTO player_price_protocol VALUES(?,?)').run(version,at);
  raw.prepare('INSERT INTO published_forecasts VALUES(1,?,?,?,?)').run(at,tip,'401999999','{}');
  raw.prepare('INSERT INTO published_forecast_heads VALUES(?,1)').run('401999999');
  for(const [id,side,book] of [[11,'OVER','DraftKings'],[12,'UNDER','DraftKings'],[13,'OVER','Winamax'],[14,'UNDER','Winamax']]){
    raw.prepare('INSERT INTO odds_study_quotes VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,at,at,1.9,side,JSON.stringify({source:'MACFLY',source_url:'https://example.test/'}),book,'401999999','7','PLAYER_POINTS_OT','price-group');
  }
  const store={prepare(sql){return {bind(...args){return {all(){return {results:raw.prepare(sql).all(...args)};}};}};},
    batch(statements){return statements.map(s=>s.all());}};
  function add(id,book,c,v,model=version){
    const value={tip,player_id:'7',player_name:'<Joueur>',selected:c,side:'OVER',reason:c?'SELECTED':'BELOW_THRESHOLD'};
    if(model)value.player_price_variant={model_version:model,selected:v,side:'UNDER',reason:v?'SELECTED':'BELOW_MIN_RETURN',
      over_quote_id:book==='Winamax'?13:11,under_quote_id:book==='Winamax'?14:12,information_at:at,minimum_decimal_odds:1.75,decimal_odds:1.9,line:10.5,probabilities:{over:.45,under:.55,push:0}};
    raw.prepare('INSERT INTO odds_study_decisions VALUES(?,?,?,?,?,?,?)').run(id,book,'401999999',1,at,JSON.stringify(value),'PLAYER_POINTS_OT');
  }
  function settle(arm,id,seq,status,net){
    const table=arm==='current'?'odds_study_settlements':'player_price_settlements';
    const recorded=day+'20:'+String(seq).padStart(2,'0')+':00.000Z';
    raw.prepare('INSERT INTO '+table+' VALUES(?,?,?,?,?,?)').run(seq,id,recorded,recorded,status,net);
  }
  return {store,add,settle,raw};
}
test('cohorte appariée isolée par bookmaker, corrections tardives, un seul côté réglé et passes',async()=>{
  const {store,add,settle,raw}=fixture();
  add(1,'DraftKings',true,false);add(2,'DraftKings',false,true);add(3,'DraftKings',true,true);add(4,'DraftKings',false,false);
  add(5,'Winamax',true,false);add(6,'Winamax',true,true,null);add(7,'Winamax',true,true,'ancien');
  settle('current',1,1,'LOST',-1);settle('current',1,2,'WON',.9);
  settle('variant',2,3,'LOST',-1);settle('current',3,4,'WON',.9);settle('current',5,5,'UNSETTLEABLE',null);
  raw.prepare('INSERT INTO odds_study_decisions VALUES(?,?,?,?,?,?,?)').run(8,'Winamax','401999999',1,at,
    JSON.stringify({tip,selected:false,player_price_exclusion:{model_version:version,reason:'CONFLICTING_OFFERS'}}),'PLAYER_POINTS_OT');
  const data=await playerPriceSummary(store),[w,d]=data.bookmakers;
  assert.equal(data.activated_at,at);
  assert.equal(w.current.net_if_unsettleable_lost,-1);
  assert.equal(w.reports.reported_pairs,0);
  assert.deepEqual(w.exclusions,[{reason:'CONFLICTING_OFFERS',count:1}]);
  assert.deepEqual([d.opportunities,d.games,d.both_selected,d.completed_pairs,d.paired_delta_units],[4,1,1,2,-1.9]);
  assert.deepEqual([d.current.net_units,d.current.max_drawdown_units,d.current.roi,d.current.passes],[1.8,1,.9,2]);
  assert.deepEqual([d.variant.net_units,d.variant.pending,d.variant.roi,d.variant.passes],[-1,1,-1,2]);
  assert.equal(d.verified_pretip,4);
  assert.equal(d.completed_dates,0);
  assert.equal(d.partially_completed_dates,1);
  assert.equal(d.current.net_excluding_top_two_dates,null);
  assert.equal(d.recent.every(row=>row.pre_tip_verified),true);
  assert.deepEqual(d.current.pass_reasons,[{reason:'BELOW_THRESHOLD',count:2}]);
  assert.deepEqual([w.opportunities,w.current.unsettleable,w.current.net_units,w.completed_pairs,w.paired_delta_units],[1,1,null,0,null]);
  raw.prepare('UPDATE odds_study_quotes SET received_at=? WHERE side=?').run(tip,'UNDER');
  const later=await playerPriceSummary(store);
  assert.equal(later.bookmakers[0].recent[0].pre_tip_verified,false);
  assert.equal(later.bookmakers[1].verified_pretip,0);
  settle('variant',3,6,'LOST',-1);
  const closed=(await playerPriceSummary(store)).bookmakers[1];
  assert.deepEqual([closed.completed_dates,closed.partially_completed_dates],[1,0]);
});
test('l’écran reste lisible pour un bookmaker sans prix et échappe les noms reçus',async()=>{
  const {store,add}=fixture();add(1,'DraftKings',true,true);
  const data=await playerPriceSummary(store);
  const html=readFileSync(new URL('../dashboard.html',import.meta.url),'utf8');
  const worker=readFileSync(new URL('../worker.mjs',import.meta.url),'utf8');
  assert.equal(JSON.parse(worker.match(/^const MAX_APP_HTML=(.*);$/m)[1]),html);
  const js=html.match(/<script>([\s\S]*?)<\/script>/)[1].replace('load();setInterval(load,60000);','');
  const el={addEventListener(){}};
  const ui=runInNewContext(js+';({forecastRoute,playerPricePanel})',{document:{getElementById:()=>el,addEventListener(){}},window:el,URL,URLSearchParams,Date,Intl});
  assert.equal(ui.forecastRoute('#points-joueurs-cotes').view,'player-price');
  const rendered=ui.playerPricePanel(data);
  assert.match(rendered,/Aucune paire de décisions sur une ligne de points joueurs de Winamax/);
  assert.match(rendered,/Actuel[\s\S]+Variante/);assert.match(rendered,/cote minimum/);assert.match(rendered,/&lt;Joueur&gt;/);
  assert.match(rendered,/Enregistrement avant match vérifié/);assert.doesNotMatch(rendered,/<Joueur>/);
});

test('la couverture conserve un match sans fenêtre, les joueurs sans prix et la provenance du bookmaker',async()=>{
  const {store,raw,add}=fixture();
  raw.prepare('INSERT INTO published_forecasts VALUES(2,?,?,?,?)').run(at,tip,'401999998','{}');
  raw.prepare('INSERT INTO published_forecast_heads VALUES(?,2)').run('401999998');
  raw.prepare('INSERT INTO player_odds_windows VALUES(?,?,?)').run('401999999',tip,'DONE');
  for(const state of ['OBSERVED','NOT_VERIFIED_IN_INDEX','UNVERIFIED_OR_UNAVAILABLE']){
    raw.prepare('INSERT INTO player_odds_tasks VALUES(?,?,?)').run('401999999',tip,state);
  }
  raw.prepare("UPDATE odds_study_quotes SET payload=? WHERE bookmaker='DraftKings'").run('{"source":"LineSmart"}');
  add(1,'DraftKings',true,false);add(2,'Winamax',false,true);
  const {coverage}=await playerPriceSummary(store,Date.parse(at));
  const [unopened,closed]=coverage.games;
  assert.equal(unopened.window_status,null);
  assert.deepEqual([closed.tracked_profiles,closed.observed_profiles,closed.outside_index,closed.linesmart_compared,closed.winamax_compared],[3,1,1,1,1]);
});

test('older LineSmart decisions remain visible, without affecting certified returns or review dates',async()=>{
  const {store,raw,add,settle}=fixture();
  const write=raw.prepare("UPDATE odds_study_quotes SET payload=? WHERE id=?");
  const old=JSON.stringify({source:'LineSmart',source_url:'https://linesmart.app/nba/props/joueur/'});
  write.run(old,11);write.run(old,12);
  add(1,'DraftKings',true,false);settle('current',1,1,'WON',.9);
  add(2,'Winamax',false,true);settle('variant',2,2,'WON',.9);
  let [w,d]=(await playerPriceSummary(store)).bookmakers;
  assert.equal(d.opportunities,1);assert.equal(d.verified_pretip,1);
  assert.equal(d.current.selections,1);assert.equal(d.current.roi,null);
  assert.equal(d.market_unverified,1);assert.equal(d.market_verified.opportunities,0);
  assert.equal(d.market_verified.current.roi,null);assert.equal(d.market_verified.completed_dates,0);
  assert.equal(d.recent[0].market_evidence,'UNVERIFIED_MARKET');assert.equal(d.recent[0].pre_tip_verified,true);
  assert.equal(w.market_verified.variant.roi,.9);assert.equal(w.recent[0].market_evidence,'DIRECT_REPORTED_MARKET');
  const label={source:'LineSmart',market_parser_version:'linesmart-player-points-section-v2',market_card_label:'Points',market_card_line:12.5};
  // Separate original receipts for a new decision. Its evidence never changes the legacy pair.
  const clone=raw.prepare('INSERT INTO odds_study_quotes SELECT ?,observed_at,received_at,decimal_odds,side,?,bookmaker,match_id,subject,market,group_key FROM odds_study_quotes WHERE id=?');
  clone.run(21,JSON.stringify(label),11);clone.run(22,JSON.stringify(label),12);
  add(3,'DraftKings',true,true);
  raw.exec("UPDATE odds_study_decisions SET payload=json_set(payload,'$.player_price_variant.over_quote_id',21,'$.player_price_variant.under_quote_id',22) WHERE id=3");
  settle('current',3,3,'LOST',-1);settle('variant',3,4,'WON',.9);
  d=(await playerPriceSummary(store)).bookmakers[1];
  assert.deepEqual([d.opportunities,d.verified_pretip,d.market_verified.opportunities,d.market_unverified],[2,2,1,1]);
  assert.equal(d.current.roi,null);assert.equal(d.paired_delta_units,null);
  assert.deepEqual([d.market_verified.current.roi,d.market_verified.variant.roi,d.market_verified.paired_delta_units],[-1,.9,1.9]);
  assert.equal(d.market_verified.completed_dates,1);assert.equal(d.recent[0].market_card_line,12.5);
  assert.equal(d.recent[0].market_evidence,'LINESMART_POINTS_CARD');
  write.run(JSON.stringify({...label,market_card_label:'Rebounds'}),22);
  d=(await playerPriceSummary(store)).bookmakers[1];
  assert.equal(d.market_verified.opportunities,0);assert.equal(d.market_unverified,2);
});
