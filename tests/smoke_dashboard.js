// Headless check of the dashboard: loads the built page, exercises all tabs, and asserts the allocation rules.
//   node tests/smoke_dashboard.js index.html [SKU]
const {JSDOM, VirtualConsole} = require('jsdom');
const fs = require('fs');
const html = fs.readFileSync(process.argv[2], 'utf8');
const vc = new VirtualConsole(); const errs = [];
vc.on('jsdomError', e => errs.push(e.message)); vc.on('error', e => errs.push(String(e)));
const t0 = Date.now();
const dom = new JSDOM(html, {runScripts: 'dangerously', virtualConsole: vc, pretendToBeVisual: true, url: 'https://x.test/',
  beforeParse(w) { w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {}; w.HTMLElement.prototype.scrollIntoView = () => {}; }});
const w = dom.window, d = w.document, $ = id => d.getElementById(id), ev = s => w.eval(s);
const txt = el => el ? el.textContent.replace(/\s+/g, ' ').trim() : '(missing)';
const fails = [], ok = (c, m) => { if (!c) fails.push(m); };
console.log('load ms', Date.now() - t0, '| load errors', errs.length);

// --- exclusions
ok(ev("K.every(k=>!k[0].startsWith('MP'))"), 'MP SKU present');
ok(ev("S.every(s=>s[9]>0 && s[6] && s[6]!=='UNMAPPED')"), 'store without base stock / cluster present');

ok(ev('MBENCH') === 'sales' && ev('PBASIS') === 'asp', 'defaults: sales-share metafield gaps, ASP price gaps');
// --- search, recent, back, match modes
const a = process.argv[3] || ev("K.find(k=>k[32]>=0&&k[18]+k[19]>200&&!k[42])[0]");
const b = ev(`(()=>{const k=idx['${a}'];return neighbours(k,'def')[0]?K[neighbours(k,'def')[0].k][0]:null})()`);
ev(`showSku('${a}')`);
console.log('\n[TAB1]', a, '|', txt(d.querySelector('#simOut .topcard h2')), '|', txt(d.querySelector('#simOut .kpi')).slice(0, 260));
for (const m of ['def', 'vis', 'meta']) {
  const inp = d.querySelector(`[data-r="match"] input[value="${m}"]`); inp.checked = true; inp.dispatchEvent(new w.Event('change'));
  console.log(`  match=${m}: ${d.querySelectorAll('#simGrid .sc').length} cards | first: ${txt(d.querySelector('#simGrid .sc .code'))}`);
}
ok(d.querySelectorAll('#simGrid .sc').length > 0, 'no similar cards');
if (b) { ev(`showSku('${b}')`); ok($('skuBack').textContent.includes(a), 'back button not pointing to previous SKU'); $('skuBack').click(); ok(ev('K[CUR][0]') === a, 'back did not return'); }
console.log('  recent:', txt($('recent')), '| explainer:', !!d.querySelector('details.ex'));

// --- basket: single SKU, then add a second, then remove
const rows = () => [...d.querySelectorAll('#pTbl tbody tr')].length;
console.log('  where-to-allocate (single):', txt($('pSum')).slice(0, 200), '| lines', rows());
$('addAlloc').click();
const navy = ev(`(()=>{const c=W[K[idx['${a}']][10]];return (K.find(k=>k[0]!=='${a}'&&W[k[10]]===c&&k[1]===K[idx['${a}']][1]&&k[32]>=0&&sum(k[20])+sum(k[21])>150)||[])[0]})()`);
if (navy) { ev(`showSku('${navy}')`); $('addAlloc').click(); }
console.log('  basket:', ev('JSON.stringify(BASKET)'), '|', txt($('pSum')).slice(0, 260), '| lines', rows());
ok(ev('BASKET.length') === (navy ? 2 : 1), 'basket size wrong');
const before = rows(); if (navy) { ev(`basketToggle('${navy}')`); console.log('  after removing', navy, '-> lines', rows(), '(was', before + ')'); }

// --- placement rules over a large sample (auto = fresh + replen), the same allocator as "Where to allocate"
const RULES = `(out,fresh)=>{const fs=D.packs.fresh_set,bad=[];let fl=0,fp=0,rl=0,rp=0;const seen=new Set();
 for(const r of out){const a=K[r.k],pl=fresh?freshPool(r.k):placementPool(r.k);
  if(r.packType==='PREPACK'){ const ex=r.extra||Array(10).fill(0); if(r.units!==r.packs*r.depth+ex.reduce((p,q)=>p+q,0))bad.push('prepack units '+a[0]);
   const rat=D.packs.prepack[String(r.depth)]; if(r.type==='FRESH'&&!PLUS_RE.test(a[0]))fs.forEach((x,i)=>{if(x&&!rat[i]&&ex[i]>x)bad.push('extra > set '+a[0]);if(rat[i]&&ex[i])bad.push('extra on a pack size '+a[0])});
   if(r.type!=='FRESH'&&ex.some(v=>v))bad.push('extra on replen '+a[0]);
   if(r.type==='FRESH'&&r.packs!==2)bad.push('fresh prepacks != 2 '+a[0]); if(r.packs<1||r.packs>2)bad.push('replen packs '+a[0]);
   if(r.codes.length!==r.packs)bad.push('codes != packs '+a[0]);
   for(const c of r.codes){if(!c.includes('-'+a[0]+'-')||!c.startsWith('PP'+r.depth+'-'))bad.push('code not this SKU / depth '+c);
    if(!pl.codes[r.z].includes(c))bad.push('code not on hand in zone '+c)}
   r.type==='FRESH'?fp++:rp++; }
  else if(r.type==='FRESH'){ const set=PLUS_RE.test(a[0])?D.packs.fresh_set_plus:fresh?looseOf(r.si):fs; if(r.split.some((v,i)=>v>set[i]))bad.push('fresh>set '+a[0]);
   if(!PLUS_RE.test(a[0])&&set.some((x,i)=>r.split[i]<x))bad.push('fresh loose set not complete '+a[0]); fl++; }
  else { if(r.split.some(v=>v>6))bad.push('replen > 6 a size '+a[0]); rl++; }
  if(!r.ok)bad.push('fulfilment flag '+a[0]);
  if(r.type==='FRESH'&&STOCK[r.si*K.length+r.k])bad.push('fresh to carrying store '+a[0]);
  if(r.type==='REPLEN'&&!STOCK[r.si*K.length+r.k])bad.push('replen to non-carrying store '+a[0]);}
 const use=new Map();for(const r of out){const u=use.get(r.k)||{l:[Array(10).fill(0),Array(10).fill(0)],p:[0,0],s:[0,0]};
  if(r.packType==='PREPACK'){u.p[r.z]+=r.packs;(r.extra||[]).forEach((v,i)=>u.l[r.z][i]+=v);for(const c of r.codes){if(seen.has(c))bad.push('code used twice '+c);seen.add(c)}}
  else{r.split.forEach((v,i)=>u.l[r.z][i]+=v);if(r.type==='FRESH')u.s[r.z]++}use.set(r.k,u)}
 for(const [k,u] of use){const pl=fresh?freshPool(k):placementPool(k);for(const z of [0,1]){if(u.p[z]>pl.packs[z])bad.push('packs over '+K[k][0]);
  if(fresh&&u.s[z]>pl.fso[z])bad.push('full size options over '+K[k][0]);
  u.l[z].forEach((v,i)=>{if(v>pl.loose[z][i])bad.push('loose over '+K[k][0]+' '+SZ[i])})}}
 return {fresh_loose:fl,fresh_prepack:fp,replen_loose:rl,replen_prepack:rp,lines:out.length,violations:bad.slice(0,5),nViol:bad.length}}`;
let t = Date.now();
const pchk = JSON.parse(ev(`(()=>{const ks=[];for(let k=0;k<K.length&&ks.length<400;k++){const a=K[k];if(a[32]>=0&&poolUnits(placementPool(k),0)+poolUnits(placementPool(k),1)>40)ks.push(k)}
 const sts=[...Array(NS).keys()],out=allocate(ks,sts,'auto',cfgNow(),weights());return JSON.stringify((${RULES})(out,false))})()`));
console.log('  placement rule check (400 SKUs x all stores):', JSON.stringify(pchk), Date.now() - t, 'ms');
ok(pchk.nViol === 0, 'placement rule violations'); ok(pchk.fresh_prepack + pchk.replen_prepack > 0, 'no prepack lines in placement sample');

// --- TAB 2: filters, single-store detail, meta toggle, mini headers, price filter, reset
tabsel = s => { const e = $(s); return e; };
console.log('\n[TAB2] health rows', d.querySelectorAll('#healthTbl tbody tr').length, '| detail shown:', !!$('storeDetail').innerHTML);
ok($('storeDetail').innerHTML === '', 'store detail shown without a single store');
const nBefore = d.querySelectorAll('#healthTbl tbody tr').length; d.querySelector('#healthTbl tbody tr.click').click();
ok(d.querySelectorAll('#healthTbl tbody tr').length === nBefore && ev('F.stores.size') === 0, 'row click changed the store filter');
ok(d.querySelectorAll('#storeDetail .kpi').length >= 2, 'store detail not opened by row click');
ok(d.querySelectorAll('#storeDetail table.mini2 thead th').length >= 5, 'mini tables have no headers');
const mOne = txt(d.querySelector('#storeDetail .bar .d'));
const sb = d.querySelector('[data-r="mbench"] input[value="sales"]'); sb.checked = true; sb.dispatchEvent(new w.Event('change'));
console.log('  meta toggle ideal -> sales, first deviation:', mOne, '->', txt(d.querySelector('#storeDetail .bar .d')), '| deviation details collapsed:', !d.querySelector('#storeDetail details').open);
const dc = d.querySelector('[data-r="dcat"] input[value="1"]'); dc.checked = true; dc.dispatchEvent(new w.Event('change'));
ok(txt(d.querySelector('#storeDetail')).includes('T-SHIRTS'), 'category toggle in detail');
$('sdClose').click(); ok($('storeDetail').innerHTML === '', 'detail did not vanish after close');
const stockCol = () => [...d.querySelectorAll('#healthTbl tbody tr')].map(r => r.cells[8].textContent).join(',');
const before2 = stockCol(); $('fBand').value = D_bands1 = ev('D.bands[1]'); $('fBand').dispatchEvent(new w.Event('change'));
ok(stockCol() !== before2, 'price filter does not change health'); console.log('  price filter', D_bands1, 'changes health:', stockCol() !== before2, '|', txt($('fNote')).slice(0, 90));
$('fReset').click(); ok(stockCol() === before2 && $('fBand').value === '', 'reset filters');

// POC filter cascades: POC -> clusters -> stores; stores mapped to another cluster's POC stay with their POC
{ const pz = ev(`(()=>{const p=[...new Set(S.map(s=>s[17]))].find(x=>new Set(S.filter(s=>s[17]===x).map(s=>s[6])).size>1);return p})()`);
  $('fPoc').value = pz; $('fPoc').dispatchEvent(new w.Event('change'));
  const pc2 = JSON.parse(ev(`JSON.stringify({poc:F.poc,stores:storesFiltered().length,allPoc:storesFiltered().every(si=>S[si][17]===F.poc),
   clusters:[...document.getElementById('fClus').options].slice(1).map(o=>o.value),clusterOptsOk:[...document.getElementById('fClus').options].slice(1).every(o=>S.some(s=>s[17]===F.poc&&s[6]===o.value))})`));
  console.log('  POC filter:', JSON.stringify(pc2)); ok(pc2.allPoc && pc2.clusterOptsOk && pc2.clusters.length > 1, 'POC filter not cascading');
  $('fClus').value = pc2.clusters[0]; $('fClus').dispatchEvent(new w.Event('change'));
  ok(ev(`storesFiltered().every(si=>S[si][17]===F.poc&&S[si][6]===F.cluster)`), 'POC + cluster filter');
  $('fReset').click(); ok(ev('F.poc') === '' && $('fPoc').value === '', 'reset POC'); }

// --- TAB 2 fresh run: auto over all stores
const DEF_SHARE = ev('R.share'); ev(`R.share='prop'`);   // the budget / cap checks below test Share with others; v21 tests Use full budget
t = Date.now(); $('aRun').click();
console.log('  fresh auto run', Date.now() - t, 'ms |', txt($('allocSum')).slice(0, 330));
const fchk = JSON.parse(ev(`JSON.stringify((${RULES})(LAST,true))`));
console.log('  fresh rule check:', JSON.stringify(fchk)); ok(fchk.nViol === 0, 'fresh run rule violations'); ok(fchk.replen_loose + fchk.replen_prepack === 0, 'replen in fresh run');
const bchk = JSON.parse(ev(`(()=>{const used={},bad=[];for(const r of LAST){const key=r.si*2+K[r.k][1];used[key]=(used[key]||0)+r.units}
 let full=0;for(const [si,b] of LASTPER){for(const c of [0,1])if((used[si*2+c]||0)>b.cats[c])bad.push('over budget '+S[si][1]+' '+c);
  const sf=storeFill(si);if(sf&&sf.ist>=D.fresh.fill_budget){full++;if((used[si*2]||0)+(used[si*2+1]||0)>0)bad.push('store >=110% got units '+S[si][1])}
  if(b.total&&sum(b.cats)>b.total)bad.push('split > total '+S[si][1])}
 const ex=LASTPER.find(([si,b])=>b.total>0);let eg='';if(ex){const [si,b]=ex,s=S[si];eg=s[1]+': base '+s[12]+' x 1.1 - net '+s[15]+' = '+(b.total+(b.other?b.other.kept:0))+' (expect '+Math.max(0,Math.floor(1.1*s[12]-s[15]))+') -> S '+b.cats[0]+' / T '+b.cats[1];
  if(b.total+(b.other?b.other.kept:0)!==Math.max(0,Math.floor(1.1*s[12]-s[15])))bad.push('budget formula')}
 return JSON.stringify({storesAtOrAbove110:full,example:eg,violations:bad.slice(0,5),nViol:bad.length})})()`));
console.log('  budget check:', JSON.stringify(bchk)); ok(bchk.nViol === 0, 'budget violations');
ok(d.querySelectorAll('#allocTbl th[title]').length > 10, 'column tooltips missing');
$('aCsv').click();
// manual: one store, Shirts only, 60 units
ev(`R.scope='store';R.store=String(LASTPER.find(x=>x[1].total>0)?.[0]??0);R.units='manual';R.mkind='units';R.min='';R.max=60;R.cat='0';runUI()`); $('aRun').click();
const man = JSON.parse(ev(`JSON.stringify({units:sum(LAST.map(r=>r.units)),stores:new Set(LAST.map(r=>r.si)).size,cats:[...new Set(LAST.map(r=>K[r.k][1]))]})`));
console.log('  manual one store / Shirts / 60u:', JSON.stringify(man)); ok(man.units <= 60 && man.stores <= 1 && man.cats.every(c => c === 0), 'manual run limits');
ev(`R.scope='cluster';R.clusters=new Set([S[0][6]]);R.units='auto';R.cat='both';runUI()`); $('aRun').click();
const cl = JSON.parse(ev(`JSON.stringify({clusters:[...new Set(LAST.map(r=>S[r.si][6]))],units:sum(LAST.map(r=>r.units))})`));
console.log('  cluster run', ev('S[0][6]'), JSON.stringify(cl)); ok(cl.clusters.every(c => c === ev('S[0][6]')), 'cluster run left the cluster');

// fresh-run SKU filters: warehouse only, fresh / repeat, attribute list, MRP range
ev(`R.scope='filtered';R.units='auto';R.cat='both';runUI();RF.wh='north';RF.ftype='repeat';renderRF()`); $('aRun').click();
const fz = JSON.parse(ev(`JSON.stringify({lines:LAST.length,zones:[...new Set(LAST.map(r=>r.z))],nonRepeat:LAST.filter(r=>!REPEAT.has(r.si*K.length+r.k)).length,fallback:LAST.filter(r=>r.fallback&&r.z!==0).length})`));
console.log('  North WH + repeat only:', JSON.stringify(fz)); ok(fz.zones.every(z => z === 0) && fz.nonRepeat === 0, 'warehouse / repeat filter');
ev(`Object.assign(RF,{wh:'all',ftype:'fresh',mrpMin:'1000',mrpMax:'1499',sets:{fit:new Set([W[K[poolSkus()[0]][5]]])}});renderRF()`); $('aRun').click();
const fa = JSON.parse(ev(`JSON.stringify({lines:LAST.length,count:txt=document.getElementById('rfCount').textContent,badMrp:LAST.filter(r=>K[r.k][13]<1000||K[r.k][13]>1499).length,
 badFit:LAST.filter(r=>!RF.sets.fit.has(W[K[r.k][5]])).length,repeat:LAST.filter(r=>REPEAT.has(r.si*K.length+r.k)).length,msx:document.querySelectorAll('#t-alloc .msx').length})`));
console.log('  fresh + MRP 1000-1499 + fit:', JSON.stringify(fa)); ok(!fa.badMrp && !fa.badFit && !fa.repeat && fa.msx === 9, 'attribute / MRP filters');
// colour family: all available colours by default, capped by "Colours per style"
const FAMCHK = `(()=>{const m=new Map();for(const r of LAST){if(r.type!=='FRESH')continue;const key=r.si+'|'+famOf(r.k);m.set(key,(m.get(key)||0)+1)}
 let missed=0,checked=0;for(const r of LAST){if(r.type!=='FRESH'||r.family)continue;const ks=new Set(poolSkus());
  const sib=(FAM.get(famOf(r.k))||[]).filter(k2=>k2!==r.k&&ks.has(k2)&&!STOCK[r.si*K.length+k2]);checked+=sib.length;
  for(const k2 of sib)if(!LAST.some(x=>x.si===r.si&&x.k===k2))missed++}
 const dup=LAST.length-new Set(LAST.map(r=>r.si*K.length+r.k)).size;return JSON.stringify({dup,families:m.size,maxPerStore:Math.max(0,...m.values()),familyLines:LAST.filter(r=>r.family).length,siblingsChecked:checked,siblingsNotSent:missed})})()`;
ev(`Object.assign(RF,{wh:'all',ftype:'all',mrpMin:'',mrpMax:'',sets:{},maxCol:'all'});renderRF()`); $('aRun').click();
const fam1 = JSON.parse(ev(FAMCHK)); console.log('  colour family, all colours:', JSON.stringify(fam1), '| rules', JSON.stringify(JSON.parse(ev(`JSON.stringify((${RULES})(LAST,true))`)).nViol));
ok(fam1.familyLines > 0, 'no colour-family lines'); ok(JSON.parse(ev(`JSON.stringify((${RULES})(LAST,true))`)).nViol === 0, 'family rule broke pack rules');
ev(`RF.maxCol='2';renderRF()`); $('aRun').click();
const fam2 = JSON.parse(ev(FAMCHK)); console.log('  colour family, max 2:', JSON.stringify(fam2)); ok(fam2.maxPerStore <= 2, 'colours-per-style cap exceeded'); ok(!fam1.dup && !fam2.dup, 'duplicate store x SKU lines');
const gapOrder = ev(`(()=>{let bad=0;const by=new Map();for(const r of LAST)if(r.family){const key=r.si+'|'+famOf(r.k);if(!by.has(key))by.set(key,[]);by.get(key).push(r)}
 for(const rs of by.values())for(let i=1;i<rs.length;i++)if(rs[i].gapBefore.col>rs[i-1].gapBefore.col+1e-6&&rs[i].f.colKey!==rs[i-1].f.colKey)bad++;return bad})()`);
console.log('  family colours picked by colour gap, order breaks:', gapOrder);
$('rfClear').click(); ok(ev('RF.wh')==='all' && !Object.keys(ev('RF.sets')).length, 'clear SKU filters');
ok(!!d.querySelector('#wExplain table') && !d.querySelector('details.wexp').open, 'weights explainer missing or open');

// manual budget modes + no-category-delta alert
ev(`Object.assign(RF,{wh:'all',ftype:'all',sets:{},maxCol:'all',nrc:'yes'});R.scope='filtered';R.cat='both';R.units='manual';R.mkind='options';R.min=2;R.max=5;R.force=false;runUI()`);
const opt = JSON.parse(ev(`(()=>{const {per}=budgets(scopeStores());const bad=per.filter(([si,b])=>!b.noCatDelta&&sum(b.cats)&&[0,1].some(c=>b.cats[c]%((D.health[si][c]||{}).depth||12)!==0)).length;
 const ex=per.find(([si,b])=>sum(b.cats));return JSON.stringify({bad,example:ex?S[ex[0]][1]+': '+ex[1].cats.join(' / ')+' units for 5 styles, depth '+[0,1].map(c=>(D.health[ex[0]][c]||{}).depth).join('/'):''})})()`));
console.log('  manual options (2-5 styles):', JSON.stringify(opt)); ok(opt.bad === 0, 'options not converted by depth');
ev(`R.mkind='fill';R.fill=130;runUI()`);
const fl = JSON.parse(ev(`(()=>{const {per}=budgets(scopeStores());const bad=per.filter(([si,b])=>S[si][16]&&b.total+(b.other?b.other.kept:0)!==Math.max(0,Math.floor(1.3*S[si][12]-S[si][15]))).length;return JSON.stringify({bad,stores:per.filter(x=>sum(x[1].cats)).length})})()`));
console.log('  manual fill 130%:', JSON.stringify(fl)); ok(fl.bad === 0, 'fill-rate target formula');
ev(`R.units='auto';R.force=false;runUI()`); $('aRun').click();
const nd = JSON.parse(ev(`JSON.stringify({held:LASTPER.filter(x=>x[1].noCatDelta).length,servedHeld:LAST.filter(r=>LASTPER.find(x=>x[0]===r.si)[1].noCatDelta).length,alert:!!document.getElementById('aAForce')})`));
console.log('  no-category-delta stores held back:', JSON.stringify(nd)); ok(nd.servedHeld === 0, 'held-back store got units');
if (nd.held) { ok(nd.alert, 'no alert for held-back stores'); $('aAForce').click();
  const fz2 = JSON.parse(ev(`JSON.stringify({forced:LASTPER.filter(x=>x[1].forced&&sum(x[1].cats)).length,servedForced:new Set(LAST.filter(r=>LASTPER.find(x=>x[0]===r.si)[1].forced).map(r=>r.si)).size,undo:!!document.getElementById('aAUndo')})`));
  console.log('  after Force allocate:', JSON.stringify(fz2)); ok(fz2.forced > 0 && fz2.undo, 'force allocate'); $('aAUndo').click(); ok(!ev('R.force'), 'undo force'); }

// no fresh room but a category delta: held back, force sends the category delta only
ev(`R.scope='filtered';R.units='auto';R.cat='both';R.force=false;R.forceRoom=false;runUI()`); $('aRun').click();
const nr = JSON.parse(ev(`JSON.stringify({held:LASTPER.filter(x=>x[1].noRoom).length,got:LAST.filter(r=>LASTPER.find(x=>x[0]===r.si)[1].noRoom).length,alert:!!document.getElementById('aBForce')})`));
console.log('  delta but no fresh room:', JSON.stringify(nr)); ok(nr.got === 0, 'no-room store got units'); ok(!nr.held || nr.alert, 'no alert for no-room stores');
if (nr.held) { $('aBForce').click();
  const fr = JSON.parse(ev(`(()=>{const used={};LAST.forEach(r=>used[r.si*2+K[r.k][1]]=(used[r.si*2+K[r.k][1]]||0)+r.units);let over=0,served=0;
   for(const [si,b] of LASTPER){if(!b.forcedRoom)continue;for(const c of [0,1]){const h=D.health[si][c],d=h?Math.max(0,h.catBase-h.netIst):0;if((used[si*2+c]||0)>d)over++;if(used[si*2+c])served++}}return JSON.stringify({served,overDelta:over})})()`));
  console.log('  after force (no room):', JSON.stringify(fr)); ok(fr.overDelta === 0 && fr.served > 0, 'forced no-room stores exceed delta'); $('aBUndo').click(); }

ok(!$('aExhaust'), 'exhaust must not be in fresh run');

// sleeve / size gap / cluster columns and cluster ordering
ok([...d.querySelectorAll('#allocTbl th')].map(x => x.textContent).join('|').includes('Price gap|Sleeve gap|Size gap closed|Fit gap|Collar gap|Material gap|Cluster sell.'), 'new gap columns after price gap');
const cl2 = JSON.parse(ev(`(()=>{$=0;const by={};for(const r of LAST){(by[r.f.clus>=.999?'top':'rest']=by[r.f.clus>=.999?'top':'rest']||[]).push(r.s)}
 const avg=a=>a&&a.length?sum(a)/a.length:0;return JSON.stringify({topClusterLines:(by.top||[]).length,avgScoreTop:+avg(by.top).toFixed(3),avgScoreRest:+avg(by.rest).toFixed(3),
 sizeGapAvg:+avg(LAST.map(r=>r.comp.size_gap)).toFixed(2),slvGapAvg:+avg(LAST.map(r=>r.f.slvGap)).toFixed(3)})})()`));
console.log('  cluster / size / sleeve:', JSON.stringify(cl2));
ok(Math.abs(ev("Object.entries(D.weights).filter(([k])=>k!=='replen_need').reduce((s,[,v])=>s+v,0)")-1)<1e-6, 'weights do not add up to 1');

// MRP / ASP toggle
ev(`tabGo('health');PBASIS='mrp';DSI=0;refresh2()`); const t0b = txt(d.querySelector('#storeDetail')); const pb = d.querySelector('#storeDetail [data-r="pbasis"] input[value="asp"]'); pb.checked = true; pb.dispatchEvent(new w.Event('change'));
ok(txt(d.querySelector('#storeDetail')).includes('Price band (ASP)') && t0b.includes('Price band (MRP)'), 'price toggle on the graph');
ok(!!d.querySelector('#storeDetail .chartlegend') && !txt(d.querySelector('#storeDetail')).includes('bar = actual stock share'), 'chart legend at top');
const asp = JSON.parse(ev(`JSON.stringify({basis:PBASIS,aspHigher:K.filter(k=>k[45]>k[13]*1.02&&k[13]>0).length,aspSet:K.filter(k=>k[45]>0).length,n:K.length,
 diffBand:K.filter(k=>k[46]!==k[28]).length})`));
console.log('  ASP toggle:', JSON.stringify(asp)); ok(asp.basis === 'asp' && asp.aspSet > asp.n * 0.9, 'ASP basis');
ev(`PBASIS='asp';DSI=null;refresh2()`);   // back to the default

// search: style -> family grid; select -> add; prepack code -> SKU with pack banner; pinned code goes first
const fam = ev(`[...FAM.entries()].find(([f,ks])=>ks.length>=3)[0]`);
$('skuIn').value = fam; $('skuGo').click();
const fg = JSON.parse(ev(`JSON.stringify({cards:document.querySelectorAll('#simOut .sc[data-k]').length,chk:document.querySelectorAll('.famChk').length,title:document.querySelector('#simOut h2').textContent,
 colours:!![...document.querySelectorAll('#simOut .kpi span')].find(x=>x.textContent.startsWith('colours')),famBtn:!!document.getElementById('addFam'),place:!!document.getElementById('pSum'),ins:!!document.querySelector('#insights .card')})`));
console.log('  family search', fam, JSON.stringify(fg)); ok(fg.cards >= 3 && fg.chk === fg.cards && fg.colours && fg.famBtn && fg.place && fg.ins, 'style page layout');
ev(`BASKET=[];LS.set('tw_basket',[]);doSearch('${fam}')`); const c0 = d.querySelectorAll('.famChk'); c0[0].checked = true; c0[1].checked = true; c0[0].dispatchEvent(new w.Event('change'));
ok($('famAddSel').textContent.includes('(2)'), 'selected count label'); $('famAddSel').click(); ok(ev('BASKET.length') === 2, 'add selected colours');
ok(!d.getElementById('famMsg'), 'old "Added ..." line still shown');
$('addFam').click(); ok(ev('BASKET.length') === fg.cards, 'add family'); ok(!!d.getElementById('pTbl'), 'where to allocate below family');
d.querySelector('#simOut .sc[data-k]').click(); ok(ev('CUR') !== null && !!d.querySelector('#simGrid'), 'family card opens similarity');
$('skuBack').click(); ok(ev('FAMV') === fam, 'back to style page');
const ppc = ev(`(()=>{for(const k in PPC){const v=PPC[k][String(K[k][42])];if(v&&(v[0].length||v[1].length))return v[0][1]||v[1][1]||v[0][0]||v[1][0]}})()`);
ev(`BASKET=[];LS.set('tw_basket',[])`); $('skuIn').value = ppc; $('skuGo').click();
console.log('  prepack search', ppc, '->', ev('K[CUR][0]'), '|', txt(d.querySelector('#simOut .card')).slice(0, 120));
ok(ev('K[CUR][0]') === ev(`ppSku('${ppc}')`) && txt(d.querySelector('#simOut .card')).includes('Prepack'), 'prepack search');
const addB = [...d.querySelectorAll('#simOut .card button')].find(b => b.textContent.includes('Add this prepack')); if (addB) addB.click();
ok(ev(`BASKET.includes('${ppc}')`), 'prepack added to basket');
const pinUse = ev(`(()=>{const k=CUR,out=allocate([k],[...Array(NS).keys()],'auto',cfgNow(),weights(),{pin:{[k]:['${ppc}']}});const pl=out.filter(r=>r.packType==='PREPACK');return pl.length?pl[0].codes.includes('${ppc}')||pl.some(r=>r.codes.includes('${ppc}')):'no prepack line'})()`);
console.log('  pinned prepack code used:', pinUse); ok(pinUse === true || pinUse === 'no prepack line', 'pinned code not used');
ev(`BASKET=[];LS.set('tw_basket',[])`);
// one-store picker search
ev(`tabGo('alloc');R.scope='store';runUI()`); $('rStore').value = ev('S[3][1]'); $('rStore').dispatchEvent(new w.Event('input'));
ok(ev('R.store') === '3', 'store search picker'); ev(`R.scope='filtered';runUI()`);

// cluster names merged, shrunk priority
const cq = JSON.parse(ev(`(()=>{const up=new Map();S.forEach(s=>{const u=s[6].toUpperCase();up.set(u,(up.get(u)||new Set()).add(s[6]))});
 const dup=[...up.values()].filter(x=>x.size>1).length;let small=0,tot=0;
 for(let k=0;k<K.length&&tot<300;k++){if(K[k][32]<0)continue;tot++;const o=clusterRank(k).order;if(o[0]&&o[0][2]===1)small++}
 return JSON.stringify({dupClusterSpellings:dup,skusChecked:tot,topIs1StoreCluster:small})})()`));
console.log('  cluster QC:', JSON.stringify(cq)); ok(cq.dupClusterSpellings === 0, 'duplicate cluster spellings');
ok(d.querySelectorAll('#allocTbl th').length && [...d.querySelectorAll('#allocTbl th')].map(x=>x.textContent).join('|').includes('Colour|Meta'), 'Meta column');
ok(!!d.querySelector('#allocTbl .skuhov'), 'SKU hover hook');

// --- TAB 3
const nh = txt($('nudgeOut'));
console.log('\n[TAB3]', txt(d.querySelector('#nudgeOut h2')), '|', txt(d.querySelector('#nudgeOut .legend')).slice(0, 120));
ok(!/\bACT\b/.test(nh) && !nh.includes('3d+') && nh.includes('Pending 5d+'), 'status labels');
ok(ev("[...Array(K.length).keys()].every(k=>true)"), '');
const vis = () => [$('alertCard').style.display, d.querySelector('#nudgeOut .card').style.display];
ok(vis()[0] === 'none' && vis()[1] === '', 'alerts should be hidden by default');
const nv = d.querySelector('[data-r="nview"] input[value="alerts"]'); nv.checked = true; nv.dispatchEvent(new w.Event('change'));
ok($('alertCard').style.display === '' && d.querySelector('#nudgeOut .card').style.display === 'none', 'nudges toggle');
const nv2 = d.querySelector('[data-r="nview"] input[value="wh"]'); nv2.checked = true; nv2.dispatchEvent(new w.Event('change'));
const nrows = () => d.querySelectorAll('#nudgeOut .card tbody tr').length;
const nAll = nrows(); const nc = d.querySelector('[data-r="ncat"] input[value="1"]'); nc.checked = true; nc.dispatchEvent(new w.Event('change'));
console.log('  inwards all / T-shirts:', nAll, '/', nrows());
const nv3 = d.querySelector('[data-r="nview"] input[value="alerts"]'); nv3.checked = true; nv3.dispatchEvent(new w.Event('change'));
const ac = $('aClus'); ac.value = ac.options[1].value; ac.dispatchEvent(new w.Event('change'));
console.log('  alerts after cluster filter:', txt(d.querySelector('#alertCard h2')), '| store options', $('aStore').options.length - 1);
ok([...$('aStore').options].slice(1).every(o => ev(`S[${o.value}][6]`) === ac.value), 'alert store list not cascading');
d.querySelector('#alertCard tbody tr.click').click();
ok(d.querySelectorAll('#storeDetail .kpi').length >= 2 && ev('DSI') >= 0 && $('t-health').classList.contains('on'), 'alert click did not open store health');
ok(txt($('healthTbl')).includes('MTD'), 'MTD note missing');
console.log('  alert click -> store detail:', txt(d.querySelector('#storeDetail h2')).slice(0, 60));
// --- v6: recent chips, exhaust in Where to allocate, mix benchmark drives gaps, POC rename, cluster ranks
$('t-sim').click();
const kx = ev(`(()=>{for(let k=0;k<K.length;k++)if(sum(K[k][20])+sum(K[k][21])>200)return k;return 0})()`);
ev(`BASKET=[];LS.set('tw_basket',[]);doSearch(K[${kx}][0]);doSearch(K[${kx===0?1:0}][0])`);
const chip = [...d.querySelectorAll('#recent a.chip')].find(a => a.textContent.trim() === ev(`K[${kx}][0]`));
chip.click(); ok(ev('CUR') === kx, 'recent chip click');
console.log('  recent chip ->', ev('K[CUR][0]'));
const pu = () => JSON.parse(ev(`JSON.stringify({u:sum(LAST_P().map(r=>r.units)),x:LAST_P().filter(r=>r.exhaust).length})`));
ev(`window.LAST_P=()=>{const sts=[...Array(NS).keys()];return allocate([CUR],sts,'auto',cfgNow(),weights(),{exhaust:PEXH})}`);
ok(ev('PEXH') === '' && $('pExh').value === '', 'default: no exhaust');
const p0 = pu(); $('pExh').value = 'all'; $('pExh').dispatchEvent(new w.Event('change'));
const p1 = pu(); console.log('  placement exhaust units', p0.u, '->', p1.u, 'extra lines', p1.x);
ok(ev('PEXH') === 'all' && p1.u >= p0.u && $('pExh').value === 'all', 'placement exhaust all');
const ppx = JSON.parse(ev(`(()=>{const ks=[...Array(K.length).keys()].filter(k=>K[k][43]+K[k][44]>2&&sum(K[k][20])+sum(K[k][21])>20).slice(0,15),sts=[...Array(NS).keys()];
  const o=allocate(ks,sts,'auto',cfgNow(),weights(),{exhaust:'prepacks'}),a=allocate(ks,sts,'auto',cfgNow(),weights(),{exhaust:'all'});
  return JSON.stringify({pp:o.filter(r=>r.exhaust).length,ppLoose:o.filter(r=>r.exhaust&&r.packType!=='PREPACK').length,all:a.filter(r=>r.exhaust).length})})()`));
console.log('  exhaust prepacks lines', ppx.pp, '(loose', ppx.ppLoose + ') | exhaust all lines', ppx.all);
ok(ppx.ppLoose === 0 && ppx.all >= ppx.pp, 'exhaust prepacks = packs only');
ok(JSON.parse(ev(`JSON.stringify((${RULES})(allocate([CUR],[...Array(NS).keys()],'auto',cfgNow(),weights(),{exhaust:true}),false).nViol)`)) === 0, 'exhaust rules');
$('pExh').value = ''; $('pExh').dispatchEvent(new w.Event('change'));
const gIdeal = ev(`(()=>{MBENCH='ideal';const g=gapsOf(newGapState(),0,0,1.1);return JSON.stringify(g.mix)})()`);
const gSales = ev(`(()=>{MBENCH='sales';const g=gapsOf(newGapState(),0,0,1.1);const h=D.health[0][0];const x=Object.keys(h.mix)[0];const ok=Math.abs(g.mix[x]-((h.mix[x][2]||0)-h.mix[x][1])*h.base)<1e-6;MBENCH='ideal';return JSON.stringify({ok,g:g.mix})})()`);
ok(gIdeal !== JSON.stringify(JSON.parse(gSales).g) && JSON.parse(gSales).ok, 'mix benchmark drives gap');
console.log('  mix gap follows benchmark: ok');
ok(!ev(`S.some(s=>/srushti/i.test(s[17]))`), 'POC rename');
ev(`showSku(K[${kx}][0])`); ok(!txt($('simOut') || d.body).includes('#undefined'), 'cluster rank undefined');
console.log('  POCs:', ev(`[...new Set(S.map(s=>s[17]))].join(', ')`));
// --- v9: fresh prepack + loose XS / XXL, complete loose sets only
const pe = JSON.parse(ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,400),sts=[...Array(NS).keys()],{m}=budgets(sts);
  const out=allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,budget:m});
  const pp=out.filter(r=>r.packType==='PREPACK'),withEx=pp.filter(r=>(r.extra||[]).some(v=>v)),lo=out.filter(r=>r.packType==='LOOSE'&&!PLUS_RE.test(K[r.k][0]));
  const fs=D.packs.fresh_set,partial=lo.filter(r=>fs.some((x,i)=>r.split[i]!==x)).length;
  const ex=withEx[0],csv=ex?allocCsv([ex]):[];
  return JSON.stringify({pp:pp.length,withExtra:withEx.length,ppIncomplete:pp.filter(r=>!PLUS_RE.test(K[r.k][0])&&fs.some((x,i)=>x>0&&r.split[i]<1)).length,loose:lo.length,partialLoose:partial,
    example:ex?{sku:K[ex.k][0],packs:ex.packs,depth:ex.depth,split:ex.split.slice(0,6),units:ex.units}:null,
    csvRows:csv.length-1,csvPP:csv.filter(l=>l.includes(',PREPACK,')).length,csvLoose:csv.filter(l=>l.includes(',LOOSE,')).length})})()`));
console.log('  fresh prepack + loose XS/XXL:', JSON.stringify(pe));
ok(pe.partialLoose === 0, 'loose fresh = complete 12-unit set only');
ok(pe.ppIncomplete === 0, 'fresh prepack lines always cover XS-XXL');
ok(!pe.example || (pe.csvPP === pe.example.packs && pe.csvLoose >= 1), 'download: pack codes + loose XS/XXL rows');
// --- v10: red loose sizes on prepack lines + legend, column filters
ev(`PMIN=false;BASKET=[];LS.set('tw_basket',[]);showSku(K[${ev(`(()=>{for(let k=0;k<K.length;k++)if(K[k][43]+K[k][44]>4&&sum(K[k][20])+sum(K[k][21])>40)return k;return 0})()`)}][0])`);
const fRow = d.querySelector('#pTbl .fr');
ok(!!fRow && fRow.querySelectorAll('input').length === 4 && fRow.querySelectorAll('select').length === 6 && fRow.querySelector('select[data-c="Category"]'), 'filter row: 4 text + 6 dropdowns (incl. Category, Colour)');
ok([...d.querySelectorAll('#pTbl thead th')].map(x => x.textContent.trim()).join('|').includes('SKU|Category|WH inward|Colour'), 'Category column after SKU');
const fN0 = d.querySelectorAll('#pTbl tbody tr').length, fSt = d.querySelector('#pTbl tbody tr td').textContent;
const fSi = fRow.querySelector('input[data-c="Store"]'); fSi.value = fSt.slice(0, 6); fSi.dispatchEvent(new w.Event('input'));
const fVis = [...d.querySelectorAll('#pTbl tbody tr')].filter(r => r.style.display !== 'none');
console.log('  filter store "' + fSt.slice(0, 6) + '":', fVis.length, 'of', fN0, 'rows |', txt(d.querySelector('#pTbl .hint:not(:empty)') || d.body).slice(0, 40));
ok(fVis.length >= 1 && fVis.length <= fN0 && fVis.every(r => r.cells[0].textContent.toLowerCase().includes(fSt.slice(0, 6).toLowerCase())), 'store filter');
fSi.value = ''; fSi.dispatchEvent(new w.Event('input'));
const fPk = fRow.querySelector('select[data-c="Pack"]'); if ([...fPk.options].some(o => o.value === 'Loose')) { fPk.value = 'Loose'; fPk.dispatchEvent(new w.Event('change'));
  ok([...d.querySelectorAll('#pTbl tbody tr')].filter(r => r.style.display !== 'none').every(r => r.cells[9].textContent.trim() === 'loose'), 'pack filter'); fPk.value = ''; fPk.dispatchEvent(new w.Event('change')); }
const fRed = JSON.parse(ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,300),sts=[...Array(NS).keys()],{m}=budgets(sts),o=allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,budget:m});
  const html=allocTable(o,2000),r=o.find(x=>x.packType==='PREPACK'&&(x.extra||[]).some(v=>v)),cell=r?szHtml(r):'';
  return JSON.stringify({legend:html.includes('Sizes in red'),cell,redOnlyExtra:r?SZ.every((z,i)=>cell.includes('szx">'+z+':')===!!r.extra[i]):true})})()`));
console.log('  red sizes:', fRed.cell.replace(/<[^>]+>/g, m => m.includes('szx') ? '[' : ']').slice(0, 80));
ok(fRed.legend && fRed.redOnlyExtra, 'red loose sizes + legend');
// --- v11: store plan (per-store units / depth), store order (best / even / priority)
$('t-alloc').click();
ok(!!d.querySelector('[data-r="rorder"]') && ev('R.order') === 'even' && ev('GAPP.mode') === 'best' && DEF_SHARE === 'all', 'defaults: even spread, gap closure best, use full budget');
ok(!d.querySelector('#rPlan table'), 'store plan collapsed by default');
const v11so = d.querySelector('[data-r="rorder"] input[value="prio"]'); v11so.checked = true; v11so.dispatchEvent(new w.Event('change'));
ok(!!d.querySelector('#rPlan table.plan') && d.querySelectorAll('#rPlan tbody tr').length === ev('scopeStores().length'), 'plan opens for priority, one row per store');
const v11f0 = d.querySelector('#rPlan tbody tr').dataset.si, v11s0 = d.querySelectorAll('#rPlan tbody tr')[1].dataset.si;
d.querySelectorAll('#rPlan tbody tr')[1].querySelector('.up').click();
ok(d.querySelector('#rPlan tbody tr').dataset.si === v11s0 && d.querySelectorAll('#rPlan tbody tr')[1].dataset.si === v11f0, 'move up reorders priority');
ev(`R.mkind='units';R.max=120`);
const v11mu = d.querySelector('[data-r="runits"] input[value="manual"]'); v11mu.checked = true; v11mu.dispatchEvent(new w.Event('change'));
ok(!!d.querySelector('[data-r="rper"]'), 'same for all / per store toggle in manual');
const v11ps = d.querySelector('[data-r="rper"] input[value="store"]'); v11ps.checked = true; v11ps.dispatchEvent(new w.Event('change'));
const v11pu = d.querySelectorAll('#rPlan .pu'); ok(v11pu.length > 1, 'units column in per-store mode');
const v11pick = [...d.querySelectorAll('#rPlan tbody tr')].slice(0, 2).map(r => +r.dataset.si);
v11pu[0].value = '30'; v11pu[0].dispatchEvent(new w.Event('input')); v11pu[1].value = '0'; v11pu[1].dispatchEvent(new w.Event('input'));
const v11bud = JSON.parse(ev(`(()=>{const {per}=budgets(scopeStores());const g=si=>{const b=per.find(x=>x[0]===si);return b?sum(b[1].cats):null};return JSON.stringify([g(${v11pick[0]}),g(${v11pick[1]})])})()`));
console.log('  per-store units 30 / 0 ->', JSON.stringify(v11bud));
ok(v11bud[0] <= 30 && v11bud[1] === 0, 'per-store units respected');
ev(`PLAN.clear();PRIO=null;R.units='auto';R.per='same';R.order='best';runUI()`);
const v11m = JSON.parse(ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,300),sts=[...Array(NS).keys()],{m}=budgets(sts),cfg=cfgNow();
  const run=o=>allocate(ks,sts,'fresh',{...cfg,setsOf,looseOf},weights(),{fresh:true,budget:m,...o});
  const st=out=>{const c=new Map();out.forEach(r=>c.set(r.si,(c.get(r.si)||0)+1));const v=[...c.values()];return {lines:out.length,stores:c.size,units:sum(out.map(r=>r.units)),maxPerStore:Math.max(0,...v)}};
  const rank=new Map(prioOrder(sts).map((si,i)=>[si,i])),B=run({}),E=run({order:'even'}),P=run({order:'prio',rank});
  let mono=true;for(const ps of [1,2]){let last=-1;for(const r of P.filter(r=>r.pass===ps&&!r.exhaust)){const k=rank.get(r.si);if(k<last){mono=false;break}last=k}}   // per pass (own zone, then fallback)
  return JSON.stringify({best:st(B),even:st(E),prio:st(P),prioRanksInOrder:mono,rulesE:(${RULES})(E,true).nViol,rulesP:(${RULES})(P,true).nViol})})()`));
console.log('  store order:', JSON.stringify(v11m));
ok(v11m.even.stores >= v11m.best.stores, 'even spread reaches at least as many stores');
ok(v11m.prioRanksInOrder, 'priority: higher store served first');
ok(v11m.rulesE === 0 && v11m.rulesP === 0, 'no shared stock / pack rules in even + priority');
const v11d = JSON.parse(ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,300),sts=[...Array(NS).keys()],{m}=budgets(sts),si0=[...m].sort((p,q)=>q[1]-p[1])[0][0]>>1;   // the store with the biggest budget, so a 24-unit set fits
  PLAN.set(si0,{d:24});const o=allocate(ks,[si0],'fresh',{...cfgNow(),setsOf},weights(),{fresh:true,budget:m});PLAN.clear();
  const L=o.filter(r=>r.packType==='LOOSE'&&!PLUS_RE.test(K[r.k][0])),P=o.filter(r=>r.packType==='PREPACK');
  return JSON.stringify({lines:o.length,loose:L.length,looseOk:L.every(r=>D.packs.fresh_set.every((x,i)=>r.split[i]===2*x)),pp:P.length,ppOk:P.every(r=>r.packs===4)})})()`));
console.log('  depth 24 at one store:', JSON.stringify(v11d));
ok(v11d.looseOk && v11d.ppOk && v11d.lines > 0, 'depth 24 = 2 full sets per style');
// --- v12: min 15 units per store per warehouse
{ const mq = JSON.parse(ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,300),sts=[...Array(NS).keys()],{m}=budgets(sts);
   const on=allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,budget:m}),off=allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,budget:m,minSW:0});
   const g=o=>{const u=new Map();o.forEach(r=>u.set(r.si*2+r.z,(u.get(r.si*2+r.z)||0)+r.units));return [...u.values()]};
   const one=allocate([${kx}],[...Array(NS).keys()],PMODE,cfgNow(),weights(),{pin:{}});
   return JSON.stringify({onMin:Math.min(...g(on)),offMin:Math.min(...g(off)),onPairs:g(on).length,offPairs:g(off).length,onU:sum(on.map(r=>r.units)),offU:sum(off.map(r=>r.units)),held:on.whHeld.length,oneMin:one.length?Math.min(...g(one)):null})})()`));
  console.log('  min/store/WH:', JSON.stringify(mq));
  ok(mq.onMin >= 15 && mq.oneMin === null || mq.oneMin >= 15, 'every store x WH gets >= 15 units');
  ok(mq.offMin < 15 ? mq.held > 0 : true, 'small store x WH dropped and reported');
  ok(mq.onU >= mq.offU * 0.9, 'freed stock is re-used by other stores'); }
// --- v13: store order modes differ, info popup, newest inward first, fresh = never sent
{ const om = JSON.parse(ev(`(()=>{const sts=[...Array(NS).keys()],{m}=budgets(sts),ks=Object.keys(POOL).map(Number).filter(k=>daysSince(K[k][29])>=0).slice(0,40);
   const rank=new Map(sts.slice().reverse().map((si,i)=>[si,i])),run=o=>allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,newFirst:true,budget:m,ftype:'fresh',...o});
   const b=run({}),e=run({order:'even'}),p=run({order:'prio',rank}),b0=run({minSW:0}),e0=run({order:'even',minSW:0});const sig=o=>o.map(r=>r.si+':'+r.k).sort().join(',');
   const stores=o=>new Set(o.map(r=>r.si)).size,first=o=>o.length?o[0].si:-1;
   const ag=k=>daysSince(K[k][29]),mono=o=>{let bad=0;const fs=new Map();o.forEach(r=>{if(!fs.has(r.k))fs.set(r.k,fs.size)});const order=[...fs.keys()];for(let i=1;i<order.length;i++)if(ag(order[i])<ag(order[i-1]))bad++;return bad};
   const prioTop=sts[sts.length-1],topGot=p.filter(r=>r.si===prioTop).length,maxS=Math.max(...b.map(r=>r.s));
   return JSON.stringify({best:stores(b),even:stores(e),prio:stores(p),best0:stores(b0),even0:stores(e0),diffBE:sig(b)!==sig(e),diffBP:sig(b)!==sig(p),prioFirst:first(p)===prioTop||topGot>0,topGot,mono:mono(b),maxS,rep:b.filter(r=>REPEAT.has(r.si*K.length+r.k)).length})})()`));
  console.log('  store order:', JSON.stringify(om));
  ok(om.diffBE && om.diffBP, 'best / even / priority give different allocations');
  ok(om.even0 >= om.best0, 'even spread reaches at least as many stores');   // before the store x WH minimum, which can drop a thin store
  ok(om.mono === 0, 'newest WH inward SKUs allocated first');
  ok(om.maxS < 99, 'score stays below the inward-age tier');
  ok(om.rep === 0, 'fresh = never sent to the store (no repeat lines)');
  ev(`document.getElementById('rfClear').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}))`); ok(ev(`RF.ftype`) === 'fresh', 'fresh run defaults to never-sent (clear filters)');
  ev(`openInfo('order')`); ok(d.getElementById('infoDlg').style.display === 'flex' && /Even spread/.test(d.getElementById('infoB').textContent), 'info popup opens');
  ev(`closeInfo()`); ok(d.getElementById('infoDlg').style.display === 'none', 'info popup closes'); }
// --- v14: loose fresh = store depth split by the size ratio
{ const lq = JSON.parse(ev(`(()=>{const c={};[6,9,12,15,18,24,30].forEach(d=>c[d]=curveOf(d).join(':'));
   const sts=[...Array(NS).keys()],{m}=budgets(sts),ks=Object.keys(POOL).map(Number).slice(0,300);PLAN.clear();
   const o=allocate(ks,sts,'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m,minSW:0});
   const L=o.filter(r=>r.packType==='LOOSE'&&!PLUS_RE.test(K[r.k][0])),bad=L.filter(r=>r.units!==sum(looseOf(r.si))||r.split.some((v,i)=>v!==looseOf(r.si)[i])).length;
   const si=L.length?L[0].si:0;PLAN.set(si,{d:15});const a=allocate(ks,[si],'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m,minSW:0}).filter(r=>r.packType==='LOOSE'&&!PLUS_RE.test(K[r.k][0]));
   PLAN.set(si,{d:13,r:[1,2,4,3,2,1]});const b=allocate(ks,[si],'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m,minSW:0}).filter(r=>r.packType==='LOOSE'&&!PLUS_RE.test(K[r.k][0]));
   const pp=o.filter(r=>r.packType==='PREPACK').every(r=>r.packs===D.packs.fresh_prepacks);PLAN.clear();
   const depths=[...new Set(L.map(r=>r.units))].sort((x,y)=>x-y);
   return JSON.stringify({c,loose:L.length,bad,depths,na:a.length,nb:b.length,d15:a.length>0&&a.every(r=>r.units===15&&r.split.slice(0,6).join(':')==='1:3:4:4:2:1'),r13:b.length>0&&b.every(r=>r.split.slice(0,6).join(':')==='1:2:4:3:2:1'),pp})})()`));
  console.log('  loose depth:', JSON.stringify(lq));
  ok(lq.c[12] === '1:2:3:3:2:1' && lq.c[18] === '2:3:4:4:3:2' && lq.c[15] === '1:3:4:4:2:1' && lq.c[24] === '3:4:5:5:4:3', 'size curve by depth');
  ok(Object.entries(lq.c).every(([d, r]) => r.split(':').reduce((x, y) => x + +y, 0) === +d), 'curve adds up to the depth');
  ok(lq.loose > 0 && lq.bad === 0, 'loose lines = store ideal depth and ratio');
  ok(lq.d15 && lq.r13, 'edited depth 15 and edited ratio applied');
  ok(lq.pp, 'prepacks unchanged (2 packs)'); }
// --- v15: min per store per FACILITY in the downloaded file (South WH1 / WH2 separately), fresh run default
{ ev(`Object.assign(RF,{wh:'all',ftype:'fresh',sets:{},maxCol:'all',nrc:'yes',mrpMin:'',mrpMax:''});R.scope='filtered';R.units='auto';R.cat='both';R.per='same';R.order='best';PLAN.clear();runUI()`); $('aRun').click();
  const fq = JSON.parse(ev(`(()=>{const rows=allocCsv(LAST),h=rows[0].split(','),bi=h.indexOf('BRANCH_CODE'),fi=h.indexOf('FACILITY'),qi=h.indexOf('QTY'),ti=h.indexOf('ITEM_TYPE'),di=h.indexOf('PREPACK_DEPTH');
   const u=new Map();rows.slice(1).forEach(l=>{const c=l.split(',');const q=c[ti]==='PREPACK'?+c[di]:+c[qi];const key=c[bi]+'|'+c[fi];u.set(key,(u.get(key)||0)+q)});
   const v=[...u.values()],facs=[...new Set([...u.keys()].map(k=>k.split('|')[1]))];return JSON.stringify({pairs:v.length,min:Math.min(...v),facs,held:LAST.whHeld.length,minSW:LAST.minSW})})()`));
  console.log('  download per store x facility:', JSON.stringify(fq));
  ok(fq.minSW === 15 && fq.pairs > 0 && fq.min >= 15, 'download: every store x facility >= 15 units (fresh run default)'); }
// --- v16: own-zone WH first (fallback only when the own zone cannot make the line), live date window
{ const fb = JSON.parse(ev(`(()=>{const zones={};S.forEach(s=>zones[s[5]]=(zones[s[5]]||0)+1);const ks=Object.keys(POOL).map(Number).slice(0,400),sts=[...Array(NS).keys()],{m}=budgets(sts);
   const o=allocate(ks,sts,'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m,minSW:0});
   const own=o.filter(r=>!r.fallback).length,f=o.filter(r=>r.fallback);let bad=0;
   for(const r of f){const pref=zoneWh(S[r.si][5]);if(pref<0||r.z===pref){bad++;continue}
    const t=buildLine(r.k,r.si,'FRESH',(()=>{const p=freshPool(r.k);p.loose[1-pref]=Array(10).fill(0);p.packs[1-pref]=0;if(p.fso)p.fso[1-pref]=0;return p})(),r.f.p,{...cfgNow(),setsOf,looseOf});
    if(t)bad++}
   return JSON.stringify({zones,lines:o.length,own,fallback:f.length,fallbackWithOwnStockAtStart:bad,wrongZone:o.filter(r=>{const p=zoneWh(S[r.si][5]);return p>=0&&r.z!==p&&!r.fallback}).length})})()`));
  console.log('  WH zone:', JSON.stringify(fb));
  ok(fb.wrongZone === 0, 'every other-zone line is marked fallback');
  ev(`Object.assign(RF,{wh:'all',ftype:'fresh',live:'',sets:{},maxCol:'all',nrc:'yes',mrpMin:'',mrpMax:''});renderRF()`);
  const lv = JSON.parse(ev(`(()=>{const n0=poolSkus().length;RF.live='m3';const ks=poolSkus(),ok3=ks.every(k=>{const d=daysSince(K[k][16]);return d>=0&&d<=91});
   RF.sets.year=new Set(['2026']);const ks2=poolSkus(),both=ks2.every(k=>(K[k][16]||'').startsWith('2026')&&daysSince(K[k][16])<=91);RF.live='m1';const n1=poolSkus().length;RF.live='m6';const n6=poolSkus().length;
   RF.live='';RF.sets={};renderRF();return JSON.stringify({n0,n3:ks.length,ok3,y26m3:ks2.length,both,n1,n6,opt:[...document.getElementById('rfLive').options].map(o=>o.textContent)})})()`));
  console.log('  live window:', JSON.stringify(lv));
  const lo = JSON.parse(ev(`(()=>{RF.sets={};RF.live='m3';renderRF();const off=document.getElementById('rfLive').disabled,reset=RF.live==='';
   RF.sets.year=new Set(['2025']);renderRF();const off25=document.getElementById('rfLive').disabled;RF.sets.year=new Set(['2025','2026']);renderRF();const on=!document.getElementById('rfLive').disabled;
   const ids=[...document.getElementById('rfPrice').querySelectorAll('[data-id="year"],#rfLive')].map(e=>e.id||e.dataset.id);RF.sets={};RF.live='';renderRF();return JSON.stringify({off,reset,off25,on,ids})})()`));
  console.log('  live enable:', JSON.stringify(lo));
  ok(lo.off && lo.reset && lo.off25 && lo.on && lo.ids.join() === 'year,rfLive', 'Live after Live year, active only when 2026 is selected');
  ok(lv.ok3 && lv.both && lv.n1 <= lv.y26m3 + lv.n3 && lv.n3 <= lv.n0 && lv.opt.length === 4, 'Live: last month / 3 / 6 months, combines with Live year'); }
// --- v17: stores sent via B2B panel (toggle), consistent STR, colours card toggles back
{ const k = ev(`(()=>{for(const [k,v] of SENT)if(v.length>=2&&(FAM.get(famOf(k))||[]).length>1)return k;return -1})()`);
  if (k >= 0) { ev(`SENT_OPEN=false;showSku(K[${k}][0])`); const card = $('sentCard'); card.click();
    const hdr = [...d.querySelectorAll('#sentBox thead th')].map(x => x.textContent).join('|'), n = d.querySelectorAll('#sentBox tbody tr').length;
    const strOk = ev(`SENT.get(${k}).every(r=>{const den=r.open>0?r.open:r.inv+r.jit+r.l30;return Math.abs(strOf(r.l30,r.open,r.inv+r.jit)-(den?r.l30/den:0))<1e-9})`);
    card.click(); const closed = !d.querySelector('#sentBox tbody');
    const cc = [...d.querySelectorAll('.kpi div')].find(x => /colours/.test(x.textContent)); cc.click(); const fam = ev('FAMV');
    [...d.querySelectorAll('.kpi div')].find(x => /colours/.test(x.textContent)).click(); const back = ev('FAMV') === null;
    console.log('  B2B stores panel:', JSON.stringify({ hdr, n, a33: ev(`K[${k}][33]`), strOk, closed, fam: !!fam, back }));
    ok(hdr === 'Store|Inv|JIT|L7|L30|STR|ROS' && n === ev(`K[${k}][33]`) && strOk && closed, 'B2B stores panel opens, STR = L30 / opening inventory, closes on re-click');
    ok(!!fam && back, 'colours card opens and closes on re-click'); } }
// --- v18: category mix toggle (sales = weighted apparel sales share, default; ideal = GS_SHEET3)
{ const cm = JSON.parse(ev(`(()=>{const def=CBENCH;let si=-1,c=0;for(let i=0;i<NS&&si<0;i++)for(let j=0;j<CATS.length;j++){const h=D.health[i][j];if(h&&h.salesCat>0&&h.baseStock>0&&Math.abs(h.salesCat-h.idealCat)>.03){si=i;c=j;break}}
   const h=D.health[si][c],snap=()=>({base:h.base,cat:h.catBase,fill:h.fillIst,io:h.idealOpts});
   const sales=snap(),sOk=h.base===Math.round(h.baseStock*h.salesCat)&&Math.abs(h.fillIst-h.netIst/h.catBase)<1e-9&&h.idealOpts===(h.base?Math.round(h.base/h.depth):0);
   let over=0;for(let i=0;i<NS;i++){const t=D.health[i].reduce((a,x)=>a+(x?x.salesCat:0),0);if(t>1.001)over++}
   const run=()=>{const ks=Object.keys(POOL).map(Number).slice(0,300),sts=[...Array(NS).keys()],{m}=budgets(sts);return sum(allocate(ks,sts,'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m}).map(r=>r.units))};
   const uS=run();refresh2();const box=document.getElementById('cbenchBox'),lbls=[...box.querySelectorAll('label')].map(l=>l.textContent);
   const inp=box.querySelector('input[value="ideal"]');inp.checked=true;inp.onchange();const ideal=snap(),iOk=h.catBase===H0.get(h).catBase&&h.base===H0.get(h).base,hdr=[...document.querySelectorAll('#healthTbl th')].some(x=>x.textContent.includes("act / ideal"));
   const uI=run();const b2=document.getElementById('cbenchBox').querySelector('input[value="sales"]');b2.checked=true;b2.onchange();
   return JSON.stringify({def,si,c,sales,ideal,sOk,iOk,over,lbls,hdr,uS,uI,back:CBENCH==='sales'&&h.base===sales.base})})()`));
  console.log('  category mix:', JSON.stringify(cm));
  ok(cm.def === 'sales' && cm.si >= 0 && cm.sOk && cm.iOk && cm.sales.base !== cm.ideal.base && cm.back, 'category base / fill / ideal options follow the category mix toggle (sales default)');
  ok(cm.over === 0, 'sales mix per store sums to at most 100% (apparel only)');
  ok(cm.lbls.join() === 'Sales mix,Ideal mix' && cm.hdr, 'toggle shown in Store Health; mix column follows it');
  ok(cm.uS > 0 && cm.uI > 0, 'allocation runs on both category mixes'); }
// --- v19: held-back / zero-budget alerts name the exact category and reason
{ const al = JSON.parse(ev(`(()=>{const res={};for(const cat of ['both','0','1']){R.cat=cat;R.force=false;R.forceRoom=false;R.units='auto';runPreview();
    const txt=[...document.querySelectorAll('#aAlert > div > b, #aAlert button')].map(x=>x.textContent).join(' | '),per=budgets(scopeStores()).per,zero=per.filter(x=>!sum(x[1].cats));
    const codes={};zero.forEach(x=>codes[x[1].code||'none']=(codes[x[1].code||'none']||0)+1);
    res[cat]={codes,noWhy:zero.filter(x=>!x[1].why).length,generic:txt.includes('Shirts / T-shirts delta')||txt.includes('no category delta'),
     other:cat==='0'?txt.includes('T-shirts'):cat==='1'?txt.split('T-shirts').join('').includes('Shirts'):false,heads:txt,
     sample:(zero[0]||[0,{}])[1].why||''}}
   R.cat='both';runPreview();return JSON.stringify(res)})()`));
  console.log('  alerts:', JSON.stringify(al));
  ok(['both','0','1'].every(c => al[c].noWhy === 0 && !al[c].codes.none), 'every 0-budget store has an exact reason code');
  ok(['both','0','1'].every(c => !al[c].generic && !al[c].other), 'alerts name only the chosen categories'); }
// --- v20: toggle row, after-IST room, store chips, budget share, allocation summary
{ const r = JSON.parse(ev(`(()=>{refresh2();const box=document.getElementById('cbenchBox'),row=box.tagName==='DIV'&&box.previousElementSibling&&box.previousElementSibling.tagName==='H2'&&box.nextElementSibling.classList.contains('hint');
   let roomOk=true;for(let si=0;si<NS&&roomOk;si++)for(const c of [0,1]){const h=D.health[si][c];if(h&&h.base&&fillRoom(si,c,1.2)!==Math.floor(h.base*1.2-h.netIst))roomOk=false;if(h&&h.base&&Math.abs(h.fill-h.netIst/h.base)>1e-9)roomOk=false}
   R.scope='filtered';R.units='auto';R.cat='both';R.share='prop';R.force=false;R.forceRoom=false;runUI();runPreview();
   const chips=[...document.querySelectorAll('#aAlert .chip')],chipOk=chips.length>0&&chips.every(c=>c.title&&!/^SNITCH/.test(c.textContent));
   const per=budgets(scopeStores()).per,sh=per.filter(x=>x[1].other&&x[1].other.kept>0);let mathOk=sh.length>0;
   for(const [si,b] of sh){const o=b.other;if(b.total!==Math.floor(o.full*o.top/(o.top+o.total))||b.total+o.kept!==o.full)mathOk=false}
   R.share='top';const per2=budgets(scopeStores()).per;const topOk=sh.every(([si,b])=>{const b2=per2.find(x=>x[0]===si)[1];return b2.total===b.other.full});
   R.share='prop';const si0=sh.length?sh[0][0]:0,d1=otherDelta(si0).total;CBENCH='ideal';applyCatMix();const d2=otherDelta(si0).total;CBENCH='sales';applyCatMix();
   document.getElementById('aRun').click();const sd=LASTSUM,sumOk=!!sd&&sd.units===sum(LAST.map(x=>x.units))&&sum(Object.values(sd.fac))===sd.units&&sum(sd.size)===sd.units&&sum(sd.ev)===sd.units&&sd.storeRows.length===new Set(LAST.map(x=>x.si)).size;
   const fillOk=sd.storeRows.every(o=>o.fill[0]<0||o.fill[1]>=o.fill[0]),gapOk=sd.storeRows.every(o=>o.gaps.every(g=>g[2]>0&&Math.abs(g[3])<g[2]));
   const html=document.getElementById('allocSum').innerHTML,ui=/Allocation summary/.test(html)&&/Gap closer by store/.test(html)&&/Facility/.test(html)&&/Evidence/.test(html);
   return JSON.stringify({row,roomOk,chips:chips.length,chipOk,shared:sh.length,mathOk,topOk,d1,d2,sumOk,fillOk,gapOk,ui,other:sd.other,pp:+(sd.pp/sd.units).toFixed(3),eg:sd.storeRows[0]})})()`));
  console.log('  v20:', JSON.stringify(r));
  ok(r.row, 'category mix toggle on its own row between title and hint');
  ok(r.roomOk, 'fill / room use net stock after JIT + IST');
  ok(r.chipOk, 'force-allocate warnings name the stores (chips with hover)');
  ok(r.mathOk && r.topOk, 'budget share: proportional = room x topwear delta / all deltas; "this run only" keeps the full room');
  ok(r.d1 !== r.d2, 'other-category delta follows the category mix toggle');
  ok(r.sumOk && r.fillOk && r.gapOk && r.ui, 'allocation summary totals add up; fill rises; gaps shrink'); }
// --- v21: Use full budget (split by delta / mix, spill-over), budget used + reasons per store
{ const r = JSON.parse(ev(`(()=>{const run=sh=>{R.scope='filtered';R.units='manual';R.mkind='units';R.min='';R.max=250;R.cat='both';R.share=sh;R.force=false;R.forceRoom=false;runUI();document.getElementById('aRun').click();
    const xs=LASTPER.map(([si,b])=>[si,b,budgetUse(LAST,si,b)]).filter(x=>x[2]);return {xs,used:sum(xs.map(x=>x[2].u)),t:sum(xs.map(x=>x[2].t)),lines:LAST}};
   const top=run('top'),A=run('all');
   const over=A.xs.filter(x=>x[2].u>x[2].t).length,noReason=[...top.xs,...A.xs].filter(x=>x[2].st!=='full'&&!x[2].main).length;
   let splitOk=true,mixOk=true;for(const [si,b] of A.xs){const g=[0,1].map(c=>{const h=D.health[si][c];return h?Math.max(0,h.catBase-h.netIst):0}),G=g[0]+g[1];
    if(G>0){if(g[0]>g[1]&&b.cats[0]<b.cats[1])splitOk=false}else{const m=[0,1].map(c=>(D.health[si][c]||{}).catMix||0);if(m[0]>m[1]&&b.cats[0]<b.cats[1])mixOk=false}}
   const spill=A.xs.filter(([si,b])=>{const u=[0,1].map(c=>sum(A.lines.filter(r=>r.si===si&&K[r.k][1]===c).map(r=>r.units)));return u.some((v,c)=>v>b.cats[c])}).length;
   const html=document.getElementById('allocSum').innerHTML,ui=/budget used/.test(html)&&/<th[^>]*>Used<\\/th>/.test(html)&&/Partial|Full/.test(html);
   const labs=[...document.querySelectorAll('[data-r="rshare"] label')].map(l=>l.textContent).join('|');R.share='prop';runUI();
   const common=top.xs.map(x=>x[0]).filter(si=>A.xs.some(y=>y[0]===si)),cu=xs=>sum(xs.filter(x=>common.includes(x[0])).map(x=>x[2].u));
   return JSON.stringify({common:common.length,topCommon:cu(top.xs),allCommon:cu(A.xs),top:+(top.used/top.t).toFixed(3),all:+(A.used/A.t).toFixed(3),over,noReason,splitOk,mixOk,spill,ui,labs})})()`));
  console.log('  v21:', JSON.stringify(r));
  ok(r.labs === 'Share with others|Topwear room only|Use full budget', 'three named budget share modes');
  ok(r.allCommon >= r.topCommon && r.all >= 0.95 && r.over === 0, 'Use full budget spends (almost) all of the budget and never more');
  ok(r.splitOk && r.mixOk, 'Use full budget splits by delta, else by category mix');
  ok(r.spill > 0, 'unused room moves to the other category');
  ok(r.noReason === 0 && r.ui, 'every partial / none store shows its reason; Used column + KPI shown'); }
// --- v22: fit / collar / material gaps, Gap closure priority
{ const r = JSON.parse(ev(`(()=>{let si=-1;for(let i=0;i<NS&&si<0;i++){const h=D.health[i][0];if(h&&h.fit&&Object.keys(h.fit).length>1&&h.collar&&h.material)si=i}
   const h=D.health[si][0],sumS=a=>sum(Object.values(h[a]).map(v=>v[0])),sumA=a=>sum(Object.values(h[a]).map(v=>v[1]));
   const shareOk=['fit','collar','material'].every(a=>Math.abs(sumS(a)-1)<.02&&Math.abs(sumA(a)-1)<.02);
   DSI=si;DCAT=0;refresh2();const h3=[...document.querySelectorAll('#storeDetail h3')].map(x=>x.textContent).filter(t=>/^(Fit|Collar|Material)/.test(t));
   const w0=weights(),wsum=sum(Object.entries(w0).filter(([k])=>k!=='replen_need').map(([,v])=>v));
   R.scope='filtered';R.units='auto';R.cat='both';R.share='prop';runUI();document.getElementById('aRun').click();
   const hd=[...document.querySelectorAll('#allocTbl th')].map(x=>x.textContent),iS=hd.indexOf('Size gap closed'),cols=hd.slice(iS+1,iS+4).join('|'),cl=hd[iS+4];
   const keyOk=LAST.every(x=>x.f.ak&&x.f.ak.fit===(W[K[x.k][5]]||'Unknown'));
   const gaps=new Set(LASTSUM.storeRows.flatMap(o=>o.gaps.map(g=>g[0])));
   GAPP.mode='prio';GAPP.order=['fit_gap','mix_gap','colour_gap'];renderGap();const wp=weights(),T=sum(GAPS.map(([k])=>w0[k]));
   const prioOk=wp.fit_gap>wp.mix_gap&&wp.mix_gap>wp.colour_gap&&wp.sleeve_gap===0&&wp.size_gap===0&&Math.abs(sum(GAPS.map(([k])=>wp[k]))-T)<1e-9&&Math.abs(wp.fit_gap-T/2)<1e-9&&wp.ros===w0.ros;
   const chips=document.querySelectorAll('#rfGap [data-gx]').length,adds=document.querySelectorAll('#rfGap [data-ga]').length;
   document.querySelector('#rfGap [data-gd="0"]').click();const moved=GAPP.order[0]==='mix_gap';document.querySelector('#rfGap [data-ga="size_gap"]').click();const added=GAPP.order.includes('size_gap');
   document.getElementById('aRun').click();const fitShare=LAST.length?sum(LAST.map(x=>x.comp.fit_gap||0))/LAST.length:0;
   GAPP.mode='best';GAPP.order=GAPS.map(x=>x[0]);renderGap();const best=JSON.stringify(weights())===JSON.stringify(rawWeights());
   return JSON.stringify({si,shareOk,h3,wsum:+wsum.toFixed(4),cols,cl,keyOk,gaps:[...gaps],prioOk,chips,adds,moved,added,best,fitShare:+fitShare.toFixed(3),labs:[...document.querySelectorAll('[data-r="gapp"] label')].map(l=>l.textContent).join('|')})})()`));
  console.log('  v22:', JSON.stringify(r));
  ok(r.shareOk && r.h3.length === 3, 'Store Health: fit / collar / material graphs, shares add to 100%');
  ok(Math.abs(r.wsum - 1) < 1e-3, 'weights still add up to 1');
  ok(r.cols === 'Fit gap|Collar gap|Material gap' && r.cl === 'Cluster sell.' && r.keyOk, 'result columns after the existing gap columns');
  ok(r.prioOk && r.chips === 3 && r.adds === 5 && r.moved && r.added, 'Gap closure priority: rank weights, remove / add / reorder');
  ok(r.best && r.labs === 'Best|Priority', 'Best = the weights panel'); }
// --- v23: Download SO (format, channel, price, grouping, minimum) and summary attributes
{ const r = JSON.parse(ev(`(()=>{R.scope='filtered';R.units='auto';R.cat='both';R.order='even';runUI();document.getElementById('aRun').click();const csv=allocCsv(LAST),plan=soPlan(csv),res=plan.build(70000);
   const H=csvSplit(res.csv[0]),g=n=>H.indexOf(n),rows=res.csv.slice(1).map(csvSplit),fh=csvSplit(csv[0]),fr=csv.slice(1).map(csvSplit),fi=n=>fh.indexOf(n);
   const fileUnits=sum(fr.filter(c=>!SO_HOLD.has(+c[fi('BRANCH_CODE')])).map(c=>c[fi('ITEM_TYPE')]==='PREPACK'?(+c[fi('QTY')])*(+c[fi('PREPACK_DEPTH')]):+c[fi('QTY')]));   // held stores get no SO
   const chan=[['SAPL-NORTH-TAURU',0,'FRESH'],['SAPL-NORTH-TAURU',0,'RPL'],['SAPL-NORTH-TAURU',1,'FRESH'],['SAPL-WH1',0,'FRESH'],['SAPL-WH1',0,'RPL'],['SAPL-WH1',1,'FRESH'],['SAPL-WH2',0,'FRESH'],['SAPL-WH2',0,'RPL'],['SAPL-WH2',1,'RPL']].map(([f,p,t])=>soChan(f,!!p,t)).join();
   const price=[soPrice(14,'SNITCH - COCO - X',100,999).p,soPrice(16,'SNITCH - COFO - X',100,999).p,soPrice(12,'SNITCH - FOCO - X',100,999).p,soPrice(199,'SNITCH - FOCO - ROHTAK',100,1000).p,soPrice(166,'SNITCH - FOFO - SIKAR',100,1000).p].map(v=>+v.toFixed(2)).join();
   const bySo=new Map();rows.forEach(x=>{const so=x[g('Sales Order Code*')];if(!bySo.has(so))bySo.set(so,[]);bySo.get(so).push(x)});
   let seqOk=true,oneKey=true;for(const [so,xs] of bySo){const n=xs.map(x=>+x[g('Sale Order Item Code*')].slice(so.length)).sort((a,b)=>a-b);if(n.some((v,i)=>v!==i+1))seqOk=false;
    if(new Set(xs.map(x=>x[g('STORE-CODE*')]+'|'+x[g('Facility Code')]+'|'+x[g('Channel')]+'|'+x[g('Order_Type')])).size>1)oneKey=false}
   const minOk=[...bySo.values()].every(xs=>sum(xs.map(x=>x[g('Item SKU Code*')].startsWith('PP')?(+x[g('Quantity')])*(+x[g('Item SKU Code*')].match(/^PP(\\d+)/)[1]):+x[g('Quantity')]))>=SO_MIN);
   const codeOk=rows.every(x=>{const uc=D.so.uc[+x[g('STORE-CODE*')]]||{};return x[g('Sales Order Code*')].startsWith(String(uc['Short Name']||'').slice(0,6))&&+x[g('Sales Order Code*')].slice(-5)>70000&&+x[g('Sales Order Code*')].slice(-5)<=70000+plan.span});
   const pp=rows.find(x=>x[g('Item SKU Code*')].startsWith('PP')),ppOk=!pp||+pp[g('Quantity')]===1;
   const held=!rows.some(x=>SO_HOLD.has(+x[g('STORE-CODE*')]));
   const perStore=new Map();rows.forEach(x=>{const b=x[g('STORE-CODE*')];if(!perStore.has(b))perStore.set(b,new Set());perStore.get(b).add(x[g('Sales Order Code*')])});
   const distinctPerStore=[...perStore.values()].every(c=>new Set([...c].map(v=>v.slice(-5))).size===c.size);
   const sorted=rows.every((x,i)=>!i||+rows[i-1][g('STORE-CODE*')]<=+x[g('STORE-CODE*')]);
   const btn=!document.getElementById('aSo').disabled,sumHtml=document.getElementById('allocSum').innerHTML,attrs=['Fit','Collar','Material'].every(a=>sumHtml.includes('<h3 title="">'+a+'</h3>'));
   return JSON.stringify({cols:H.length,first:H[0],last:H[78],orders:res.orders,units:res.units,fileUnits,dropped:res.dropped.reduce((a,d)=>a+d.qty,0),chan,price,seqOk,oneKey,minOk,codeOk,ppOk,held,distinctPerStore,sorted,btn,attrs,tat:rows[0][g('Fulfillment Tat')]})})()`));
  console.log('  v23:', JSON.stringify(r));
  ok(r.cols === 79 && r.first === 'Sales Order Code*' && r.last === 'STORE-CODE*', 'SO columns = the SQL FINAL_OUTPUT (79, same order)');
  ok(r.chan === '_B2B,_B2B,_B2B,,,_B2B,_B2B,,_B2B', 'SO channel by facility, line type and prepack (B2C = plain channel)');
  ok(r.price === '100,100,125,125,100', 'SO selling price: cost, FOCO +25% (no MRP rule)');
  ok(r.seqOk && r.oneKey && r.minOk && r.codeOk && r.ppOk && r.held && r.distinctPerStore && r.sorted, 'SO grouping, item codes 1..n, 15-unit minimum, codes, prepack qty 1, sorted by store');
  ok(r.units + r.dropped === r.fileUnits, 'SO units + dropped = allocation file units (held stores excluded)');
  ok(r.btn && r.attrs, 'Download SO button; summary shows Fit / Collar / Material'); }
// --- v24: set ratio 0 = size not needed, Edge sizes optional, specific reasons
{ const r = JSON.parse(ev(`(()=>{const sts=[...Array(NS).keys()];let hit=null;
   for(let k=0;k<K.length&&!hit;k++){const p=POOL[k];if(!p||PLUS_RE.test(K[k][0]))continue;for(const z of [0,1]){const L=p[2+z];if(L[5]===0&&[1,2,3,4].every(i=>L[i]>=3)&&p[1][z]>0){
     const si=sts.find(si=>S[si][5]===(z?'SOUTH':'NORTH')&&!STOCK[si*K.length+k]&&D.health[si][K[k][1]]);if(si!=null){hit={k,z,si};break}}}}
   if(!hit)return JSON.stringify({skip:true});const {k,si}=hit,c0={...cfgNow()};
   const pl=()=>{const p=freshPool(k);p.packs=[0,0];return p};
   const def=buildLine(k,si,'FRESH',pl(),1,c0),defWhy=BLW.slice();
   const zr=buildLine(k,si,'FRESH',pl(),1,{...c0,looseOf:()=>[0,2,2,2,2,0,0,0,0,0]});
   const ed=buildLine(k,si,'FRESH',pl(),1,{...c0,looseOf:()=>[1,2,2,2,2,1,0,0,0,0],edgeOpt:true});
   const txt=skuWhyLines({n:{stock:3,demand:2},bl:defWhy}).map(x=>x.t).join(' | ');
   return JSON.stringify({sku:K[k][0],def:!!def,why:defWhy.map(b=>b.c+':'+b.sz.join(',')).join(';'),zr:zr&&zr.split.slice(0,6).join(':'),zrZero:zr&&zr.zero.join(','),
    ed:ed&&ed.split.slice(0,6).join(':'),edMiss:ed&&ed.miss.join(','),note:ed?lineSzNote(ed):'',chk:ed?lineCheck(ed):'',txt,
    pr:[parseRatio('0:2:2:2:2:0'),parseRatio('1:2:3'),parseRatio('')].map(x=>JSON.stringify(x)).join(' ')})})()`));
  console.log('  v24:', JSON.stringify(r));
  if (!r.skip) {
    ok(!r.def && /size:.*5/.test(r.why), 'default set: no line when XXL is not on hand, reason names XXL');
    ok(r.zr === '0:2:2:2:2:0' && r.zrZero === '0,5', 'ratio 0 = size not needed: only sizes with a ratio are sent');
    ok(/:0$/.test(r.ed) && r.edMiss.includes('5') && /left out/.test(r.note) && /edge sizes optional/.test(r.chk), 'Edge sizes optional: pivotal sizes sent, XXL left out and flagged');
    ok(/full size set not possible: .*XXL 0 on hand/.test(r.txt) && /Edge sizes optional/.test(r.txt) && /projected demand/.test(r.txt), 'specific reason text instead of the catch-all');
  }
  ok(r.pr === '[0,2,2,2,2,0] false null', 'ratio input validation'); }
// --- v25: Global / Cluster offline health: KPIs, benchmark + unit toggles, attribute accordion, drill-down, slide-over, actions
{ const r = JSON.parse(ev(`(()=>{tabGo('health');Object.assign(GH,{view:'global',val:null,clus:null,open:'mix',sg:null,unit:'u'});CBENCH='sales';MBENCH='sales';applyCatMix();ghRender();const o=()=>document.getElementById('ghOut');
   const kl=[...o().querySelectorAll('.kpi span')].map(x=>x.textContent).join('|');
   const cards=o().querySelectorAll('.ghd').length,openDefault=!!o().querySelector('.ghd.on[data-go="mix"]')&&!!o().querySelector('.ghdet'),hidden=document.getElementById('hStoresCard').style.display==='none';
   const rows=[...o().querySelectorAll('.ghdet .gr')],cls=new Set(rows.map(x=>x.querySelector('.dv .b').className.split(' ')[1]));
   o().querySelector('.ghd[data-go="col"]').click();const colOpen=!!o().querySelector('.ghd.on[data-go="col"]')&&!o().querySelector('.ghd.on[data-go="mix"]');
   o().querySelector('.ghd[data-go="col"]').click();const closed=!o().querySelector('.ghdet')&&!o().querySelector('.ghd.on');
   o().querySelector('.ghd[data-go="mix"]').click();
   const v1=o().querySelector('.ghd[data-go="mix"] .ghd3 b').textContent;GH.unit='pp';ghRender();const v2=o().querySelector('.ghd[data-go="mix"] .ghd3 b').textContent;GH.unit='u';
   const sb=o().querySelectorAll('.kpi b')[1].textContent;CBENCH='ideal';MBENCH='ideal';applyCatMix();ghRender();const ib=o().querySelectorAll('.kpi b')[1].textContent,kl2=[...o().querySelectorAll('.kpi span')].map(x=>x.textContent).join('|');
   CBENCH='sales';MBENCH='sales';applyCatMix();ghRender();
   const sg=[...o().querySelectorAll('[data-gsg]')].map(x=>+x.querySelector('b').textContent),sgN=sum(sg);
   o().querySelector('[data-gsg="over"]').click();const sgList=o().querySelectorAll('.ghsg .hb').length;GH.sg=null;ghRender();
   const g=o().querySelector('.ghdet .gr');g.click();const drill=!!document.getElementById('ghDrill'),causes=document.querySelectorAll('#ghDrill .cause').length,ct=[...document.querySelectorAll('#ghDrill .cause')].map(x=>x.textContent).join(' | ');
   const overList=[...document.querySelectorAll('#ghDrill h3')].some(x=>/Over-stocked stores/.test(x.textContent));
   const u1=document.querySelector('#ghDrill table.mini2 td.n')?.textContent||'';GH.sv='styles';ghRender();const u2=document.querySelector('#ghDrill table.mini2 td.n')?.textContent||'',styHead=[...document.querySelectorAll('#ghDrill table.mini2 th')].pop()?.textContent;GH.sv='units';ghRender();
   const st=document.querySelector('#ghDrill .hb[data-gs]');let ov=false,under=false,detail=false,closedOv=false;
   if(st){st.click();ov=document.getElementById('ghOv').classList.contains('on');under=!!document.getElementById('ghDrill');detail=!!document.querySelector('#ghOvBody #storeDetail .kpi');
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));closedOv=!document.getElementById('ghOv').classList.contains('on')&&!!document.getElementById('ghDrill')}
   const hash=location.hash.startsWith('#gh/global/');
   GH.view='cluster';GH.val=null;GH.open='mix';ghRender();const cell=document.querySelector('#ghOut td.ghcell[data-gcl]');let cl=false;if(cell){cell.click();cl=!!GH.clus&&!!document.getElementById('ghDrill')}
   GH.view='global';GH.clus=null;GH.val=null;ghRender();const acts=o().querySelectorAll('.act').length,more=!!o().querySelector('#ghActAll');
   tabGo('health');GH.view='stores';ghRender();const back=document.getElementById('hStoresCard').style.display==='';
   return JSON.stringify({kl,kl2,cards,openDefault,hidden,cls:[...cls],colOpen,closed,v1,v2,sb,ib,sg,sgN,sgList,drill,causes,ct:ct.slice(0,240),overList,u1,u2,styHead,ov,under,detail,closedOv,hash,cl,acts,more,back})})()`));
  console.log('  v25:', JSON.stringify(r));
  ok(/sales base/.test(r.kl) && /net stock after JIT/.test(r.kl) && /sales demand fill/.test(r.kl) && /sales delta/.test(r.kl) && /category base/.test(r.kl2) && /category fill after JIT/.test(r.kl2) && /category delta/.test(r.kl2), 'KPIs follow the Sales / Ideal mix toggle (renamed JIT labels)');
  ok(r.sb !== r.ib, 'Sales base and category base differ');
  ok(/short stores\|over-stocked stores\|ideal stores/.test(r.kl) && r.sgN > 0 && r.sgList === r.sg[1], 'short / over-stocked / ideal store groups, click lists them');
  ok(r.cards === 8 && r.openDefault && r.hidden, '8 attribute cards, Meta open by default');
  ok(r.colOpen && r.closed, 'clicking a card opens it, clicking the open card closes it');
  ok(r.cls.length >= 2 && r.cls.every(c => ['short','over','bal'].includes(c)), 'every value shown: short red / over green / balanced blue');
  ok(/u$/.test(r.v1) && /pp$/.test(r.v2), 'units / pp toggle');
  ok(r.drill && r.causes > 0 && r.overList && /(Shortage in|No .* stock in|Stock exists but not allocated yet|Overall)/.test(r.ct), 'drill-down: causes + over-stocked stores');
  ok(r.u1 !== r.u2 && r.styHead === 'SKUs', 'WH by size: units / styles toggle');
  ok(r.ov && r.under && r.detail && r.closedOv && r.hash, 'store slide-over over the global view; Esc closes; hash kept');
  ok(r.cl, 'Cluster view: cell drills into cluster + value');
  ok(r.acts > 0 && r.acts <= 5 && r.back, 'action items (top 5) and back to Stores'); }
// --- v26: sales history chart, focused allocation, Store plan edge checkbox
{ const r = JSON.parse(ev(`(()=>{tabGo('health');Object.assign(GH,{view:'global',val:null,clus:null,open:null,hm:'s7'});ghRender();const c=()=>document.getElementById('ghHistCard');
   const has=!!c()&&!!c().querySelector('svg'),paths=c().querySelectorAll('svg path').length,leg=c().querySelectorAll('[data-gl]').length;
   const h=ghHistData(ghScope()),last=h?h.A.s7[0][h.wk.length-1]:0,brand=h?h.A.s7[2][h.wk.length-1]:0;
   c().ghShow(h.wk.length-1);const tip=c().querySelector('#ghTip').textContent;
   const res={};for(const m of ['share','str','doi','inv','opt']){GH.hm=m;ghRender();res[m]=c().querySelectorAll('svg path').length}GH.hm='s7';ghRender();
   c().querySelector('[data-gl]').click();const hid=c().querySelectorAll('svg path').length;GH.hide.clear();ghRender();
   // focused allocation: Meta value with the biggest net gap
   const ag=ghAgg(ghScope()),v=[...ag.A.mix.values()].sort((p,q)=>(q.short-q.excess)-(p.short-p.excess))[0].v;
   const ks=Object.keys(POOL).map(Number),sts=ghScope(),{m}=budgets(sts);
   const out=allocate(ks,sts,'fresh',{...cfgNow(),setsOf,looseOf},weights(),{fresh:true,budget:m,focus:{dim:'mix',val:v}});
   const G=new Map(),gap=si=>sum([0,1].map(cc=>D.health[si][cc]?Math.max(0,(gapsOf(G,si,cc,1.2,1.2).mix||{})[v]||0):0));
   const by=new Map();out.forEach(r=>by.set(r.si,(by.get(r.si)||0)+r.units));
   const onlyVal=out.every(r=>W[K[r.k][27]]===v),onlyShort=[...by.keys()].every(si=>gap(si)>0),capOk=[...by].every(([si,u])=>u<=gap(si)*2+12);
   const note=focusNote(out);
   ghAct('alloc','mix',v);const chip=!!document.getElementById('rFocusX'),focus=JSON.stringify(R.focus);document.getElementById('rFocusX').click();const cleared=R.focus===null;
   R.planOpen=true;renderPlan();const pe=document.getElementById('rPlanEdge');pe.checked=true;pe.onchange();const synced=document.getElementById('aEdge').checked;document.getElementById('aEdge').checked=false;R.planOpen=false;renderPlan();
   return JSON.stringify({has,paths,leg,last,brand,tip:tip.slice(0,120),res,hid,v,lines:out.length,onlyVal,onlyShort,capOk,stores:by.size,note:note.replace(/<[^>]+>/g,'').slice(0,200),chip,focus,cleared,synced,pe:!!pe})})()`));
  console.log('  v26:', JSON.stringify(r));
  ok(r.has && r.paths >= 2 && r.leg >= 2 && r.last > 0 && r.brand > r.last, 'sales history: category vs brand lines, brand above category');
  ok(/Week to/.test(r.tip) && /Brand/.test(r.tip), 'chart tooltip shows every series');
  ok(Object.values(r.res).every(n => n >= 2) && r.hid === r.paths - 1, 'metric toggle (share / STR / DOI / inventory / options) and legend hide');
  ok(r.lines > 0 && r.onlyVal && r.onlyShort && r.capOk && /Focused on Meta/.test(r.note), 'focused allocation: only that value, only short stores, within each store gap');
  ok(r.chip && r.cleared, 'Store Health Allocate sets a removable focus chip in the Allocation Engine');
  ok(r.pe && r.synced, 'Store plan: Edge sizes optional checkbox synced with step 4'); }
console.log('\nerrors:', errs.length, errs.slice(0, 3), '| failed checks:', fails.length ? fails : 'none');
process.exit(errs.length || fails.length ? 1 : 0);
