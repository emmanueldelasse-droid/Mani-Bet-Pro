import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parsePlayerPointQuotes,fetchPlayerPointQuotes} from '../player-odds.mjs';

const html=readFileSync(new URL('./fixtures/observed-player-point-markup.html',import.meta.url),'utf8');
const at='2026-11-23T22:40:14.000Z',start='2026-11-24T03:00:00.000Z',id='401910045';
const player={id:'5104157',team_id:'24',name:'Victor Wembanyama',predicted_points_if_active:30};
const game={id,start,status:'STATUS_SCHEDULED',away:{id:'24',name:'San Antonio Spurs'},home:{id:'23',name:'Sacramento Kings'},
  study:{pair:{primary:{player_points:{away:{players:[player]},home:{players:[]}}}}}};
test('lecture standard du tableau public LineSmart, opérateur, seuil et côtés de la même ligne',()=>{
  const q=parsePlayerPointQuotes(html,game,player,at);
  assert.deepEqual(q.map(x=>[x.source,x.bookmaker,x.player_id,x.market,x.side,x.line,x.american_odds]),[
    ['LineSmart','DraftKings','5104157','PLAYER_POINTS_OT','OVER',29.5,-110],
    ['LineSmart','DraftKings','5104157','PLAYER_POINTS_OT','UNDER',29.5,-116]]);
  assert.equal(q[0].observed_at,at);assert.equal(q[1].provider_updated_at,'2026-11-23T22:15:00.000Z');
  assert.equal(q[0].decimal_odds,1+100/110);assert.equal(q[1].decimal_odds,1+100/116);
  assert.deepEqual(parsePlayerPointQuotes(html.replace('-116','-122'),game,player,at).map(x=>x.american_odds),[-110,-122]);
});
test('un autre match, quart-temps, date périmée, mauvaise équipe ou joueur ambigu ne créent aucun prix',()=>{
  const sameLastName={...player,id:'999',team_id:'23'};
  const ambiguous={...game,study:{pair:{primary:{player_points:{home:{players:[sameLastName]},away:{players:[player]}}}}}};
  for(const [page,match,observed] of [
    [html.replaceAll('sacramento-kings','denver-nuggets'),game,at],[html.replace('10:00 PM ET','9:00 PM ET'),game,at],
    [html.replace('<b>Points</b>','<b>Points + assists</b>'),game,at],[html.replace('<b>Points</b>','<b>1st quarter Points</b>'),game,at],
    [html.replace('<th>Over</th><th>Under</th>','<th>Under</th><th>Over</th>'),game,at],[html.replace('-116','—'),game,at],
    [html,game,'2026-11-23T23:16:00Z'],[html,game,'2026-11-23T22:14:00Z'],[html,game,start],[html,ambiguous,at],
    [html,{...game,status:'STATUS_IN_PROGRESS'},at],[html.replace('"name": "San Antonio Spurs"','"name": "Boston Celtics"'),game,at]
  ])assert.deepEqual(parsePlayerPointQuotes(page,match,player,observed),[]);
});
test('une requête publique bornée par joueur : réponse refusée conservée comme indisponibilité',async()=>{
  let calls=0;
  const fetcher=async url=>{calls++;assert.match(url,/^https:\/\/linesmart\.app\/nba\/props\//);return new Response(html,{headers:{'Content-Type':'text/html'}});};
  const read=await fetchPlayerPointQuotes([game,game,game],{limit:1,clock:()=>Date.parse(at),fetcher});
  assert.equal(calls,1);assert.equal(read.lookups[0].status,'OBSERVED');assert.equal(read.quotes.length,2);
  const blocked=await fetchPlayerPointQuotes([game],{limit:4,clock:()=>Date.parse(at),fetcher:async()=>new Response('',{status:403})});
  assert.deepEqual(blocked.quotes,[]);assert.equal(blocked.lookups[0].status,'HTTP_403');
  const late=await fetchPlayerPointQuotes([game],{clock:()=>Date.parse(start),fetcher});assert.equal(late.lookups.length,0);
});

test('le profil joueur refuse aussi un corps de prix accompagné d’une redirection',async()=>{
  let calls=0;
  const result=await fetchPlayerPointQuotes([game],{clock:()=>Date.parse(at),fetcher:async(source,opts)=>{
    calls++;assert.equal(opts.redirect,'manual');
    return new Response(html,{status:302,headers:{Location:'https://example.com/autre','Content-Type':'text/html'}});
  }});
  assert.equal(calls,1);assert.equal(result.lookups[0].status,'HTTP_302');assert.deepEqual(result.quotes,[]);
});

test('a stale provider timestamp and an absent book leave different evidence and neither produces prices',async()=>{
  for(const [page,clock,reason] of [
    [html,Date.parse(at)+2*3600000,'STALE_PROVIDER_PRICES'],
    [html.replaceAll('data-book="draftkings"','data-book="other"'),Date.parse(at),'DRAFTKINGS_PRICES_UNAVAILABLE']
  ]){
    const read=await fetchPlayerPointQuotes([game],{clock:()=>clock,fetcher:async()=>new Response(page,{headers:{'Content-Type':'text/html'}})});
    assert.equal(read.lookups[0].reason,reason);
    assert.deepEqual(read.quotes,[]);
  }
});

test('a Clippers player profile must link to the same canonical game and name the correct club and time',()=>{
  const doc=html.replaceAll('san-antonio-spurs','la-clippers').replaceAll('San Antonio Spurs','LA Clippers');
  for(const name of ['Los Angeles Clippers','LA Clippers']){
    const match={...game,away:{...game.away,name}};
    const qs=parsePlayerPointQuotes(doc,match,player,at);
    assert.equal(qs.length,2);
    assert.match(qs[0].event_url,/\/la-clippers-at-sacramento-kings-/);
    for(const bad of [
      doc.replaceAll('la-clippers-at','los-angeles-lakers-at'),
      doc.replace('LA Clippers','Los Angeles Lakers'),
      doc.replace('10:00 PM ET','9:00 PM ET')
    ])assert.deepEqual(parsePlayerPointQuotes(bad,match,player,at),[]);
  }
});

test('a hot points row is supported and a neighbouring rebounds or detached price table is never used for points',()=>{
  const table=html.match(/<table\b[\s\S]*?<\/table>/)[0];
  const hotPoints=html.replace('class="pp-row sx-prop"','class="pp-row sx-prop hot"');
  const sourceProof=parsePlayerPointQuotes(hotPoints.replace('O/U 29.5','O/U 30.5'),game,player,at);
  assert.equal(sourceProof.length,2);
  assert.ok(sourceProof.every(q=>q.market_parser_version==='linesmart-player-points-section-v2'&&
    q.market_card_label==='Points'&&q.market_card_line===30.5&&q.line===29.5));
  const empty=html.replace(table,'');
  const unrelated=html.slice(html.indexOf('<div class="pp-row'),html.indexOf('<p>Lines from'))
    .replace('pp-row sx-prop','pp-row sx-prop hot').replace('<b>Points</b>','<b>Rebounds</b>').replaceAll('29.5','6.5');
  for(const other of [unrelated,table]){
    assert.deepEqual(parsePlayerPointQuotes(empty.replace('<p>Lines from',other+'<p>Lines from'),game,player,at),[]);
  }
});

test('two price tables in the same points card are ambiguous; a separate history table does not hide a single offer',()=>{
  const table=html.match(/<table\b[\s\S]*?<\/table>/)[0];
  const history='<table><thead><tr><th>Game</th><th>Points</th></tr></thead><tbody><tr><td>MIN</td><td>9</td></tr></tbody></table>';
  for(const other of [table,table.replaceAll('29.5','14.5')]){
    assert.deepEqual(parsePlayerPointQuotes(html.replace(table,table+other),game,player,at),[]);
  }
  for(const mix of [history+table,table+history]){
    assert.deepEqual(parsePlayerPointQuotes(html.replace(table,mix),game,player,at).map(q=>q.line),[29.5,29.5]);
  }
});
