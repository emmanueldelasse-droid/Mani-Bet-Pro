import {readPublishedForecast} from './published-forecasts.mjs';
import {listProjectedOddsPlayers,fetchPlayerOddsProfile} from './player-odds.mjs';
import {fetchPlayerMarketIndex} from './player-market-index.mjs';
import {recordQuotedDecisionsWithReceipt} from './odds-study.mjs';

const utc=ms=>new Date(ms).toISOString();
const clockSql="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const windowMs=6*3600000,spacing=35000,leaseMs=75000;
const recoveryDelay=3*60000;
const dbFor=env=>env.MAX_JOURNAL.withSession?env.MAX_JOURNAL.withSession('first-primary'):env.MAX_JOURNAL;
const key=w=>[w.match_id,w.tip];
const getWindow=(db,id,tip)=>db.prepare('SELECT * FROM player_odds_windows WHERE match_id=? AND tip=?').bind(id,tip).first();
const delay=(ms,clock)=>Math.max(0,Math.min(43200,Math.ceil((ms-clock())/1000)));
function backoff(value,at){
  const requested=/^\s*\d+\s*$/.test(String(value??''))?at+Number(value)*1000:Date.parse(value);
  return utc(Math.max(at+15*60000,Number.isFinite(requested)?requested:0));
}
async function pauseSource(db,until){
  await db.prepare('UPDATE player_odds_source_gate SET backoff_until=max(coalesce(backoff_until,?),?) WHERE id=1').bind(until,until).run();
}
async function sendCurrent(env,db,w,ready,clock){
  if(!w||w.status!=='OPEN'||w.sent_generation>=w.generation)return;
  // Sending before marking is deliberate: a failed send is recoverable. Duplicate messages
  // carry the same generation and cannot reserve a second HTTP attempt.
  const body={type:'player_odds_coverage',match_id:w.match_id,tip:w.tip,generation:w.generation};
  const due=Math.min(ready,Date.parse(w.tip));
  await env.MAX_RESEARCH_QUEUE.send(body,{delaySeconds:delay(due,clock)});
  // A second delivery of the same generation is inert once the first succeeds.
  // It also recovers a delivery that exhausted all native retries during a brief outage.
  if(due+recoveryDelay<Date.parse(w.tip)){
    await env.MAX_RESEARCH_QUEUE.send({...body,recovery:true},{delaySeconds:delay(due+recoveryDelay,clock)});
  }
  // With no active lease the timestamp is the earliest intended reservation. The
  // technical cron can distinguish a lost delivery from a deliberately delayed one.
  await db.prepare(`UPDATE player_odds_windows SET sent_generation=max(sent_generation,?1),
    lease_until=CASE WHEN generation=?1 AND lease IS NULL THEN ?2 ELSE lease_until END
    WHERE match_id=?3 AND tip=?4 AND status='OPEN'`).bind(w.generation,utc(due),...key(w)).run();
}
async function advance(env,db,w,token,status,ready,clock){
  await db.prepare(`UPDATE player_odds_windows SET generation=generation+1,lease=NULL,lease_until=NULL,status=?
    WHERE match_id=? AND tip=? AND generation=? AND lease IS ?`).bind(status,...key(w),w.generation,token).run();
  const latest=await getWindow(db,...key(w));
  await sendCurrent(env,db,latest,ready,clock);
}
const verifiedPairs=`SELECT subject,max(observed_at) observed_at,source_url FROM (
  SELECT subject,observed_at,json_extract(payload,'$.source_url') source_url FROM odds_study_quotes
  WHERE match_id=?1 AND market='PLAYER_POINTS_OT' AND bookmaker='DraftKings' AND json_extract(payload,'$.source')='LineSmart'
    AND json_extract(payload,'$.period')='FULL_GAME_OT' AND observed_at>=?2 AND observed_at<?3
  GROUP BY subject,observed_at,group_key HAVING count(DISTINCT side)=2) GROUP BY subject`;

async function registerPlayers(db,head,lookups,now){
  const id=head.match_id,tip=head.tip;
  const players=listProjectedOddsPlayers(head.visible).map(p=>({id:String(p.id),team:String(p.team_id),name:p.name}));
  const [,known]=await db.batch([
    db.prepare(`INSERT INTO player_odds_tasks(match_id,tip,player_id,team_id,player_name,ranking)
      SELECT ?1,?2,json_extract(j.value,'$.id'),json_extract(j.value,'$.team'),json_extract(j.value,'$.name'),j.key
      FROM player_odds_windows w JOIN json_each(?3) j WHERE w.match_id=?1 AND w.tip=?2 AND w.mode='AWAITING_INDEX' AND w.status='OPEN'
      ON CONFLICT DO NOTHING`).bind(id,tip,JSON.stringify(players)),
    db.prepare(verifiedPairs).bind(id,utc(Date.parse(tip)-windowMs),tip)
  ]);
  const observed=new Map(known.results.map(q=>[q.subject,q]));
  const seeds=[...observed.values()].map(q=>({player_id:q.subject,status:'OBSERVED',source_url:q.source_url,observed_at:q.observed_at}));
  for(const l of lookups){
    if(String(l.match_id)!==id||observed.has(String(l.player_id))||Date.parse(l.observed_at)>now||Date.parse(l.observed_at)<Date.parse(tip)-windowMs||l.observed_at>=tip)continue;
    seeds.push({...l,status:l.status==='OBSERVED'?'UNVERIFIED_OR_UNAVAILABLE':l.status});
    if(l.status==='HTTP_429')await pauseSource(db,backoff(l.retry_after,Date.parse(l.observed_at)));
  }
  if(seeds.length)await db.batch(seeds.map(s=>db.prepare(`UPDATE player_odds_tasks SET planned=1,status=?,source_url=?,observed_at=?,recorded_at=${clockSql}
    WHERE match_id=? AND tip=? AND player_id=? AND status IN ('PROJECTED','QUEUED')`).bind(s.status,s.source_url??null,s.observed_at,id,tip,String(s.player_id))));
  return players.length;
}

export async function schedulePlayerOddsCoverage(env,games,{lookups=[],clock=Date.now}={}){
  const db=dbFor(env),now=clock(),output=[];
  for(const game of new Map(games.map(g=>[String(g.id),g])).values()){
    const id=String(game.id),start=Date.parse(game.start);
    if(!Number.isFinite(start))continue;
    const tip=utc(start),until=start-now;
    if(game.status!=='STATUS_SCHEDULED'||until<=0||until>2*windowMs)continue;
    const head=await readPublishedForecast(db,id);
    if(!head||head.tip!==tip)continue;
    await db.prepare(`INSERT INTO player_odds_windows(match_id,tip,edition_id) SELECT ?,?,? WHERE ${clockSql}<? ON CONFLICT DO NOTHING`)
      .bind(id,tip,head.id,tip).run();
    const w=await getWindow(db,id,tip);
    if(!w)continue;
    if(until<=windowMs&&lookups.length&&w.mode==='AWAITING_INDEX')await registerPlayers(db,head,lookups,now);
    const ready=Math.max(start-windowMs,now)+output.length*spacing;
    const expected=w.lease_until?Date.parse(w.lease_until):Math.max(start-windowMs,Date.parse(w.created_at));
    const deliveryOverdue=w.sent_generation===w.generation&&until<=windowMs&&now>=expected+(w.lease?0:recoveryDelay);
    if(w.status==='OPEN'&&deliveryOverdue)await advance(env,db,w,w.lease,'OPEN',ready,clock);
    else await sendCurrent(env,db,w,ready,clock);
    output.push({match_id:id,status:w.status});
  }
  return output;
}
// Repair only D1 publications. Queue deliveries still enforce the source gate, the
// six-hour HTTP window, head identity and the final cutoff.
export async function repairPlayerCoverageWindows(env,{clock=Date.now}={}){
  if(!env.MAX_JOURNAL||!env.MAX_RESEARCH_QUEUE)return [];
  const db=dbFor(env),now=clock();
  const candidates=await db.prepare(`SELECT h.match_id AS id,p.tip AS start,'STATUS_SCHEDULED' AS status
    FROM published_forecast_heads h JOIN published_forecasts p ON p.id=h.edition_id
    LEFT JOIN player_odds_windows w ON w.match_id=h.match_id AND w.tip=p.tip
    WHERE p.tip>?1 AND p.tip<=?2 AND (w.match_id IS NULL OR (w.status='OPEN' AND
      (w.sent_generation<w.generation OR
       (p.tip<=?3 AND ((w.lease IS NOT NULL AND w.lease_until<=?1) OR
        (w.lease IS NULL AND (w.lease_until<=?4 OR
          (w.lease_until IS NULL AND w.created_at<=?4 AND p.tip<=?5))))))))
    ORDER BY p.tip,h.match_id`).bind(utc(now),utc(now+2*windowMs),utc(now+windowMs),
      utc(now-recoveryDelay),utc(now+windowMs-recoveryDelay)).all();
  return schedulePlayerOddsCoverage(env,candidates.results,{clock});
}

async function markIndex(db,w,edition,options){
  let index={status:'UNAVAILABLE',reason:'INTERRUPTED_INDEX',players:[]},cost=0;
  if(!w.index_status||w.index_status==='RETRY_INDEX'){
    await db.prepare("UPDATE player_odds_windows SET index_status='STARTED' WHERE match_id=? AND tip=? AND lease=?").bind(...key(w),w.lease).run();
    index=await (options.fetchIndex??fetchPlayerMarketIndex)(edition.visible,options);cost++;
  }
  const ranked=listProjectedOddsPlayers(edition.visible),ids=new Set((index.players??[]).map(p=>String(p.id)));
  const verified=index.status==='INDEXED',complete=verified&&index.all_reported_players_scanned===true&&
    ids.size===index.listed_players;
  if(!complete)for(const p of ranked.slice(0,4))ids.add(String(p.id));
  const mode=complete?'LISTED_POINTS':verified?'PARTIAL_INDEX_PLUS_TOP4':'FALLBACK_TOP_4';
  const {players:unused,...metadata}=index;
  metadata.transport_revision='workerd-manual-v26';
  metadata.matched_listed_players=(index.players??[]).length;
  const code=index.http_status===429?'HTTP_429':index.status;
  const transient=index.reason==='INDEX_FETCH_FAILED'||[429,500,502,503,504].includes(index.http_status);
  const pause=index.http_status===429||index.http_status===503?backoff(index.retry_after,options.clock()):null;
  const retryAt=pause?Date.parse(pause):options.clock()+spacing;
  if(transient&&!w.index_status&&retryAt<Date.parse(w.tip)){
    const retry=[db.prepare(`UPDATE player_odds_windows SET index_status='RETRY_INDEX',index_url=?,index_at=?,index_json=?
      WHERE match_id=? AND tip=? AND lease=?`).bind(index.source_url??null,index.observed_at??null,JSON.stringify(metadata),...key(w),w.lease)];
    if(pause)retry.push(db.prepare('UPDATE player_odds_source_gate SET backoff_until=max(coalesce(backoff_until,?),?) WHERE id=1').bind(pause,pause));
    await db.batch(retry);
    return {cost,retryAt};
  }
  const writes=[
    db.prepare(`UPDATE player_odds_windows SET mode=?,index_status=?,index_url=?,index_at=?,index_json=?
      WHERE match_id=? AND tip=? AND lease=?`).bind(mode,code,index.source_url??null,index.observed_at??null,JSON.stringify(metadata),...key(w),w.lease),
    db.prepare(`UPDATE player_odds_tasks SET status=CASE WHEN player_id IN (SELECT value FROM json_each(?1)) THEN 'QUEUED' ELSE ?2 END,
      planned=CASE WHEN player_id IN (SELECT value FROM json_each(?1)) THEN 1 ELSE 0 END
      WHERE match_id=?3 AND tip=?4 AND status='PROJECTED'`).bind(JSON.stringify([...ids]),complete?'NOT_LISTED':'NOT_VERIFIED_IN_INDEX',...key(w))
  ];
  if(pause){
    const until=pause;
    writes.push(db.prepare('UPDATE player_odds_source_gate SET backoff_until=max(coalesce(backoff_until,?),?) WHERE id=1').bind(until,until));
  }
  await db.batch(writes);
  return {cost,retryAt:null};
}
async function commitStaged(db,w,edition,task,clock){
  const observed=JSON.parse(task.staged_quotes);
  if(clock()<Date.parse(w.tip)){
    const {receipt}=await recordQuotedDecisionsWithReceipt(db,edition,observed,utc(clock()));
    // Preserve the staged evidence and retry the database write without a second HTTP request.
    if(receipt.retryable)throw Error('PLAYER_PRICE_RECEIPT_RETRY_'+(receipt.reason??'PENDING'));
  }
  const saved=await db.prepare(`SELECT side,decimal_odds,json_extract(payload,'$.line') line,json_extract(payload,'$.source_url') source_url
    FROM odds_study_quotes WHERE match_id=? AND market='PLAYER_POINTS_OT' AND subject=? AND observed_at=?
    AND bookmaker='DraftKings' AND json_extract(payload,'$.source')='LineSmart'`).bind(w.match_id,task.player_id,task.observed_at).all();
  const verified=['OVER','UNDER'].every(side=>observed.some(q=>q.side===side&&saved.results.some(s=>s.side===side&&
    s.decimal_odds===q.decimal_odds&&s.line===q.line&&s.source_url===q.source_url)));
  await db.prepare(`UPDATE player_odds_tasks SET status=?,recorded_at=${clockSql},staged_quotes=NULL
    WHERE match_id=? AND tip=? AND player_id=? AND status='STAGED'`).bind(verified?'OBSERVED':'NOT_RECORDED',...key(w),task.player_id).run();
}

export async function processPlayerOddsCoverage(env,body,{fetcher=fetch,clock=Date.now,fetchIndex,fetchProfile}={}){
  if(!body||!/^\d{5,15}$/.test(String(body.match_id))||!Number.isSafeInteger(body.generation))return;
  const db=dbFor(env),w=await getWindow(db,String(body.match_id),body.tip);
  if(!w||w.status!=='OPEN')return;
  const now=clock(),tip=Date.parse(w.tip),at=utc(now);
  if(now>=tip){
    await db.prepare("UPDATE player_odds_windows SET status='EXPIRED',lease=NULL,lease_until=NULL WHERE match_id=? AND tip=?").bind(...key(w)).run();return;
  }
  if(now<tip-windowMs){
    // Even an early redelivery cannot read a market outside its six-hour window.
    await env.MAX_RESEARCH_QUEUE.send(body,{delaySeconds:delay(tip-windowMs,clock)});return;
  }
  if(body.generation!==w.generation){await sendCurrent(env,db,w,now+spacing,clock);return;}
  // A delivery may be retried after an interrupted worker. Reserve per-player before HTTP;
  // a sealed quote group is replayable, an interrupted network attempt is never repeated.
  const token=crypto.randomUUID();
  const [,,gate,lease]=await db.batch([
    db.prepare(`UPDATE player_odds_source_gate SET token=?1,next_at=?2 WHERE id=1
      AND coalesce(next_at,'')<=${clockSql} AND coalesce(backoff_until,'')<=${clockSql} AND EXISTS
      (SELECT 1 FROM player_odds_windows WHERE match_id=?3 AND tip=?4 AND generation=?5
       AND status='OPEN' AND coalesce(lease_until,'')<=${clockSql} AND ${clockSql}<tip)`).bind(token,utc(now+spacing),...key(w),w.generation),
    db.prepare(`UPDATE player_odds_windows SET lease=?1,lease_until=?2 WHERE match_id=?3 AND tip=?4 AND generation=?5
      AND EXISTS(SELECT 1 FROM player_odds_source_gate WHERE id=1 AND token=?1)`).bind(token,utc(now+leaseMs),...key(w),w.generation),
    db.prepare('SELECT next_at,backoff_until FROM player_odds_source_gate WHERE id=1'),
    db.prepare('SELECT lease,lease_until FROM player_odds_windows WHERE match_id=? AND tip=?').bind(...key(w))
  ]);
  const slot=gate.results[0],lock=lease.results[0];
  if(lock.lease!==token){
    const ready=Math.max(now+1000,...[slot.next_at,slot.backoff_until,lock.lease_until].filter(Boolean).map(Date.parse));
    if(!lock.lease)await advance(env,db,w,null,'OPEN',ready,clock);
    else if(lock.lease_until<=at)await advance(env,db,w,lock.lease,'OPEN',ready,clock);
    else{
      // Do not acknowledge away the only recovery if the earlier owner crashed.
      await env.MAX_RESEARCH_QUEUE.send(body,{delaySeconds:delay(ready,clock)});
    }
    return;
  }
  w.lease=token;
  const edition=await readPublishedForecast(db,w.match_id);
  if(!edition||edition.tip!==w.tip){await advance(env,db,w,token,'SUPERSEDED',now,clock);return;}
  await db.prepare(`UPDATE player_odds_tasks SET status='INTERRUPTED',recorded_at=${clockSql}
    WHERE match_id=? AND tip=? AND status='STARTED'`).bind(...key(w)).run();
  const staged=await db.prepare("SELECT * FROM player_odds_tasks WHERE match_id=? AND tip=? AND status='STAGED'").bind(...key(w)).all();
  for(const task of staged.results){
    const sealedEdition=task.edition_id===edition.id?edition:await readPublishedForecast(db,w.match_id,task.edition_id);
    if(sealedEdition)await commitStaged(db,w,sealedEdition,task,clock);
  }
  let cost=0;
  if(w.mode==='AWAITING_INDEX'&&clock()<tip){
    const count=await registerPlayers(db,edition,[],clock());
    // An edition can be published before its first player projections are available.
    if(!count){await advance(env,db,w,token,'OPEN',Math.min(tip,clock()+30*60000),clock);return;}
    const index=await markIndex(db,w,edition,{fetcher,clock,fetchIndex});
    if(index.retryAt){await advance(env,db,w,token,'OPEN',index.retryAt,clock);return;}
    cost=index.cost;
  }
  const pending=await db.prepare("SELECT * FROM player_odds_tasks WHERE match_id=? AND tip=? AND (status='QUEUED' OR status LIKE 'RETRY_%') ORDER BY (status!='QUEUED'),ranking,player_id LIMIT ?").bind(...key(w),4-cost).all();
  const roster=new Map(listProjectedOddsPlayers(edition.visible).map(p=>[String(p.id),p]));
  for(const t of pending.results){
    const p=roster.get(t.player_id);
    if(!p||String(p.team_id)!==t.team_id){await db.prepare("UPDATE player_odds_tasks SET status='NO_CURRENT_PROJECTION' WHERE match_id=? AND tip=? AND player_id=? AND status=?").bind(...key(w),t.player_id,t.status).run();continue;}
    const started=await db.prepare(`UPDATE player_odds_tasks SET status='STARTED',started_at=coalesce(started_at,${clockSql}),edition_id=?
      WHERE match_id=? AND tip=? AND player_id=? AND status=? AND ${clockSql}<tip
      AND EXISTS(SELECT 1 FROM player_odds_source_gate WHERE id=1 AND coalesce(backoff_until,'')<=${clockSql})
      RETURNING player_id`).bind(edition.id,...key(w),t.player_id,t.status).first();
    if(!started)break;
    if(clock()>=tip){
      await db.prepare("UPDATE player_odds_tasks SET status='EXPIRED_BEFORE_REQUEST',started_at=NULL WHERE match_id=? AND tip=? AND player_id=? AND status='STARTED'")
        .bind(...key(w),t.player_id).run();
      break;
    }
    const {quotes,lookup}=await (fetchProfile??fetchPlayerOddsProfile)(edition.visible,p,{fetcher,clock});
    const transient=lookup.status==='SOURCE_UNAVAILABLE'||/^HTTP_(429|500|502|503|504)$/.test(lookup.status);
    const sourcePause=lookup.status==='HTTP_429'||lookup.status==='HTTP_503'?backoff(lookup.retry_after,clock()):null;
    const earliestRetry=sourcePause?Date.parse(sourcePause):clock()+spacing;
    const canRetry=transient&&t.status==='QUEUED'&&earliestRetry<tip;
    const late=Date.parse(lookup.observed_at)>=tip,status=late?'FINISHED_AFTER_TIP':quotes.length?'STAGED':
      canRetry?'RETRY_'+lookup.status:lookup.status==='OBSERVED'?'NOT_RECORDED':
      lookup.status==='SOURCE_UNAVAILABLE'?'PROFILE_FETCH_FAILED':lookup.reason??lookup.status;
    // A newer published edition can appear while the HTTP request is in flight.
    // Bind the observation to the latest version already visible at its true observation time.
    const bound=status==='STAGED'?await db.prepare(`SELECT id FROM published_forecasts WHERE match_id=? AND tip=?
      AND published_at<=? ORDER BY id DESC LIMIT 1`).bind(w.match_id,w.tip,lookup.observed_at).first():null;
    const writes=[db.prepare(`UPDATE player_odds_tasks SET status=?,source_url=?,observed_at=?,staged_quotes=?,edition_id=coalesce(?,edition_id),recorded_at=${clockSql}
      WHERE match_id=? AND tip=? AND player_id=? AND status='STARTED'`).bind(status,lookup.source_url??null,lookup.observed_at,status==='STAGED'?JSON.stringify(quotes):null,bound?.id??null,...key(w),t.player_id)];
    if(sourcePause){
      const until=sourcePause;
      writes.push(db.prepare('UPDATE player_odds_source_gate SET backoff_until=max(coalesce(backoff_until,?),?) WHERE id=1').bind(until,until));
    }
    await db.batch(writes);
    if(status==='STAGED'){
      const captured=bound?.id&&bound.id!==edition.id?await readPublishedForecast(db,w.match_id,bound.id):edition;
      await commitStaged(db,w,captured,{...t,staged_quotes:JSON.stringify(quotes),observed_at:lookup.observed_at},clock);
    }
    if(sourcePause||late)break;
  }
  const more=await db.prepare("SELECT 1 n FROM player_odds_tasks WHERE match_id=? AND tip=? AND (status IN ('PROJECTED','QUEUED','STAGED') OR status LIKE 'RETRY_%') LIMIT 1").bind(...key(w)).first();
  const next=await db.prepare('SELECT next_at,backoff_until FROM player_odds_source_gate WHERE id=1').first();
  await advance(env,db,w,token,clock()>=tip?'EXPIRED':more?'OPEN':'DONE',
    Math.max(clock(),...[next.next_at,next.backoff_until].filter(Boolean).map(Date.parse)),clock);
}

export async function readPlayerOddsCoverage(db,matchId=null){
  const store=db.withSession?db.withSession('first-primary'):db,id=matchId==null?null:String(matchId);
  const windowFrom=id?null:utc(Date.now()-72*3600000);
  const [rows,profiles,gate]=await store.batch([
    store.prepare('SELECT * FROM player_odds_windows WHERE (?1 IS NULL OR match_id=?1) AND (?2 IS NULL OR tip>=?2) ORDER BY tip DESC,match_id').bind(id,windowFrom),
    store.prepare(`SELECT t.match_id,t.tip,t.player_id,t.player_name,t.status,t.planned,t.started_at,t.observed_at,t.source_url,
      d.id AS first_decision_id,CASE WHEN o.id IS NOT NULL AND u.id IS NOT NULL AND o.group_key=u.group_key
        AND o.observed_at=t.observed_at AND u.observed_at=t.observed_at AND json_extract(o.payload,'$.source_url')=t.source_url AND json_extract(u.payload,'$.source_url')=t.source_url THEN d.id END AS paired_decision_id
      FROM player_odds_windows w CROSS JOIN player_odds_tasks t ON t.match_id=w.match_id AND t.tip=w.tip
      LEFT JOIN odds_study_decisions d ON d.rule_id='published-sportsbook-markets-v1' AND d.bookmaker='DraftKings'
        AND d.match_id=t.match_id AND d.market='PLAYER_POINTS_OT' AND d.subject=t.player_id AND d.decided_at<t.tip
      LEFT JOIN odds_study_quotes o ON o.id=json_extract(d.payload,'$.player_price_variant.over_quote_id')
      LEFT JOIN odds_study_quotes u ON u.id=json_extract(d.payload,'$.player_price_variant.under_quote_id')
      WHERE (?1 IS NULL OR w.match_id=?1) AND (?2 IS NULL OR w.tip>=?2) ORDER BY t.match_id,t.tip,t.ranking`).bind(id,windowFrom),
    store.prepare('SELECT backoff_until FROM player_odds_source_gate WHERE id=1')
  ]);
  const byWindow=new Map();
  for(const t of profiles.results){const k=t.match_id+'|'+t.tip;if(!byWindow.has(k))byWindow.set(k,[]);byWindow.get(k).push(t);}
  const windows=rows.results.map(w=>{
    const tasks=byWindow.get(w.match_id+'|'+w.tip)??[],index=JSON.parse(w.index_json??'{}');
    const attempted=tasks.filter(t=>t.started_at||t.observed_at);
    const observed=attempted.filter(t=>t.status==='OBSERVED'),refused=attempted.filter(t=>/^HTTP_(401|403|429)$/.test(t.status));
    const paired=observed.filter(t=>t.paired_decision_id!=null);
    const unavailable=attempted.filter(t=>t.status!=='OBSERVED'&&!/^HTTP_(401|403|429)$/.test(t.status)&&!['STARTED','STAGED'].includes(t.status)&&!t.status.startsWith('RETRY_'));
    return {match_id:w.match_id,tip:w.tip,edition_id:w.edition_id,mode:w.mode,status:w.status,
      index_status:w.index_status,index_url:w.index_url,index_at:w.index_at,index_http_status:index.http_status??null,
      reported_players:index.reported_players??null,matched_listed_players:index.matched_listed_players??null,
      all_reported_players_scanned:index.all_reported_players_scanned??null,
      projected_players:tasks.length,listed_players:index.listed_players??0,planned_players:tasks.filter(t=>t.planned).length,
      attempted_players:attempted.length,observed_players:observed.length,paired_players:paired.length,
      observed_without_pair:observed.length-paired.length,refused_players:refused.length,unavailable_players:unavailable.length,
      pending_players:w.status==='OPEN'?tasks.filter(t=>(['QUEUED','STARTED','STAGED'].includes(t.status)||t.status.startsWith('RETRY_'))).length:0,
      expired_unchecked:w.status==='EXPIRED'?tasks.filter(t=>!t.started_at&&!t.observed_at&&['QUEUED','PROJECTED','EXPIRED_BEFORE_REQUEST'].includes(t.status)).length:0,
      not_listed_players:tasks.filter(t=>t.status==='NOT_LISTED').length,
      outside_verified_index:tasks.filter(t=>t.status==='NOT_VERIFIED_IN_INDEX').length,
      attempts:attempted.map(({player_id,player_name,source_url,started_at,observed_at,status,first_decision_id,paired_decision_id})=>
        ({player_id,player_name,source_url,started_at,observed_at,status,first_decision_id,paired_decision_id}))};
  });
  const totals=Object.fromEntries(['projected_players','listed_players','planned_players','attempted_players','observed_players','paired_players','observed_without_pair','refused_players','unavailable_players','pending_players']
    .map(k=>[k,windows.reduce((n,w)=>n+w[k],0)]));
  return {source:'LineSmart',match_id:id,window_from:windowFrom,backoff_until:gate.results[0]?.backoff_until??null,...totals,windows};
}

// The exact server registrations of the ten v25 bootstrap windows, verified in MAX_JOURNAL.
// Neither later fixtures nor newly observed transport failures qualify for this one-time repair.
const v25Windows=[
  ['401910036','2026-11-23T22:58:43.061Z'],['401910037','2026-11-23T22:58:43.376Z'],
  ['401910038','2026-11-23T22:58:43.556Z'],['401910039','2026-11-23T22:58:43.743Z'],
  ['401910040','2026-11-23T22:58:43.966Z'],['401910041','2026-11-23T22:58:44.199Z'],
  ['401910042','2026-11-23T22:58:44.397Z'],['401910043','2026-11-23T22:58:44.584Z'],
  ['401910044','2026-11-23T22:58:44.853Z'],['401910045','2026-11-23T22:58:45.031Z']
];
const registration=`EXISTS(SELECT 1 FROM json_each(?1) j WHERE json_extract(j.value,'$[0]')=w.match_id
  AND json_extract(j.value,'$[1]')=w.created_at)`;
const v25Failure=`w.mode='FALLBACK_TOP_4' AND w.index_status='UNAVAILABLE' AND w.index_at IS NOT NULL
  AND json_extract(w.index_json,'$.reason')='INDEX_FETCH_FAILED' AND json_extract(w.index_json,'$.http_status') IS NULL
  AND json_extract(w.index_json,'$.bytes')=0 AND json_extract(w.index_json,'$.transport_revision') IS NULL`;
const beforeImage=(alias,names)=>'json_object('+names.split(' ').flatMap(k=>["'"+k+"'",alias+'.'+k]).join(',')+')';
const snapshotWindow=beforeImage('w','match_id tip edition_id created_at status mode generation sent_generation lease lease_until index_status index_url index_at index_json');
const snapshotTask=beforeImage('t','match_id tip player_id team_id player_name ranking planned status started_at observed_at recorded_at source_url staged_quotes edition_id');
const repair='v25-workerd-redirect-error';

export async function resumeUnsentPlayerMarkets(env){
  const db=dbFor(env),incidents=JSON.stringify(v25Windows),token=crypto.randomUUID();
  const proof=`EXISTS(SELECT 1 FROM player_odds_transport_repairs r WHERE r.fix=?1 AND r.token=?2 AND
    r.match_id=player_odds_tasks.match_id AND r.tip=player_odds_tasks.tip)`;
  // Snapshot, reset only previously unsent/unattempted tasks, and advance the queue
  // generation in a single transaction. Replaying the message can only dispatch unsent work.
  const [,,,,open,waiting]=await db.batch([
    db.prepare(`INSERT INTO player_odds_transport_repairs(fix,match_id,tip,token,window_json,tasks_json)
      SELECT ?2,w.match_id,w.tip,?3,${snapshotWindow},
        (SELECT json_group_array(json(s.task)) FROM (SELECT ${snapshotTask} task FROM player_odds_tasks t
          WHERE t.match_id=w.match_id AND t.tip=w.tip ORDER BY t.ranking,t.player_id) s)
      FROM player_odds_windows w WHERE ${registration} AND ${v25Failure}
        AND w.status IN ('OPEN','DONE') AND w.tip>${clockSql} AND coalesce(w.lease_until,'')<=${clockSql}
        AND NOT EXISTS(SELECT 1 FROM player_odds_transport_repairs a WHERE a.match_id=w.match_id AND a.tip=w.tip AND a.fix=?2)
      ON CONFLICT DO NOTHING`).bind(incidents,repair,token),
    db.prepare(`UPDATE player_odds_tasks SET planned=0,status='PROJECTED',started_at=NULL,observed_at=NULL,
      recorded_at=NULL,source_url=NULL,staged_quotes=NULL,edition_id=NULL WHERE ${proof} AND staged_quotes IS NULL
      AND (status='SOURCE_UNAVAILABLE' OR (started_at IS NULL AND observed_at IS NULL AND status IN ('QUEUED','NOT_VERIFIED_IN_INDEX','PROJECTED')))
      AND NOT EXISTS(SELECT 1 FROM odds_study_quotes q WHERE q.match_id=player_odds_tasks.match_id
        AND q.market='PLAYER_POINTS_OT' AND q.subject=player_odds_tasks.player_id AND json_extract(q.payload,'$.source')='LineSmart')`).bind(repair,token),
    db.prepare(`UPDATE player_odds_tasks SET status='PREVIOUS_QUOTE_PRESERVED' WHERE ${proof}
      AND status IN ('QUEUED','PROJECTED','SOURCE_UNAVAILABLE','NOT_VERIFIED_IN_INDEX') AND EXISTS
      (SELECT 1 FROM odds_study_quotes q WHERE q.match_id=player_odds_tasks.match_id AND q.market='PLAYER_POINTS_OT'
        AND q.subject=player_odds_tasks.player_id AND json_extract(q.payload,'$.source')='LineSmart')`).bind(repair,token),
    db.prepare(`UPDATE player_odds_windows AS w SET status='OPEN',mode='AWAITING_INDEX',generation=generation+1,
      lease=NULL,lease_until=NULL,index_status=NULL,index_url=NULL,index_at=NULL,index_json=NULL
      WHERE EXISTS(SELECT 1 FROM player_odds_transport_repairs r WHERE r.fix=? AND r.token=? AND r.match_id=w.match_id AND r.tip=w.tip)`).bind(repair,token),
    db.prepare(`SELECT w.*,r.token AS repair_token FROM player_odds_transport_repairs r JOIN player_odds_windows w USING(match_id,tip)
      WHERE r.fix=? AND w.status='OPEN' AND w.tip>${clockSql} ORDER BY w.tip,w.match_id`).bind(repair),
    db.prepare(`SELECT count(*) n FROM player_odds_windows w WHERE ${registration} AND w.status='OPEN'
      AND w.tip>${clockSql} AND w.lease_until>${clockSql} AND ((${v25Failure}) OR
        (w.mode='AWAITING_INDEX' AND coalesce(w.index_status,'STARTED')='STARTED'))
      AND NOT EXISTS(SELECT 1 FROM player_odds_transport_repairs a WHERE a.fix=?2 AND a.match_id=w.match_id AND a.tip=w.tip)`).bind(incidents,repair)
  ]);
  const windows=[];
  for(const [i,w] of open.results.entries()){
    if(w.repair_token===token)windows.push(w.match_id);
    await sendCurrent(env,db,w,Date.now()+i*spacing,Date.now);
  }
  return {windows,busy:waiting.results[0].n>0,fix:repair};
}
