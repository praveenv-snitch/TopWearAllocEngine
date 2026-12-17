// Saved allocations, performance analysis and store rules, end to end: the page talks to the real Worker code
// (worker/src/index.js) through an in-memory KV.
//   NODE_PATH=~/node_modules node --max-old-space-size=2500 tests/smoke_saved.js index.html
// Build index.html with TW_ALLOCS_FILE (a saved allocation dated in the past) to also check the analysis numbers.
const { JSDOM } = require('jsdom');
const fs = require('fs'), path = require('path');
const fails = [], errs = [];
const ok = (c, m) => { if (!c) { fails.push(m); console.log('  FAIL', m); } };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

(async () => {
  const worker = (await import(path.resolve(__dirname, '../worker/src/index.js'))).default;
  const store = new Map();
  const KV = {
    async get(k, o) { const v = store.get(k); if (!v) return null; return o && o.type === 'json' ? JSON.parse(v.v) : v.v; },
    async put(k, v, o = {}) { store.set(k, { v, meta: o.metadata, exp: o.expirationTtl ? Math.floor(Date.now() / 1000) + o.expirationTtl : null }); },
    async delete(k) { store.delete(k); },
    async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ name: k, metadata: v.meta, expiration: v.exp })), list_complete: true }; },
  };
  const env = { TW: KV };
  const html = fs.readFileSync(process.argv[2] || 'index.html', 'utf8');
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://topwear.test/',
    beforeParse(w) {
      w.fetch = async (u, o = {}) => { const r = await worker.fetch(new Request(new URL(u, 'https://topwear.test/'), { method: o.method || 'GET', headers: { ...(o.headers || {}), Authorization: 'Basic ' + Buffer.from('qc.user@snitch.co.in:pw').toString('base64') }, body: o.body }), env);
        const t = await r.text(); return { ok: r.ok, status: r.status, json: async () => JSON.parse(t) }; };
      w.confirm = () => true; w.alert = m => errs.push('alert: ' + m);
      w.addEventListener('error', e => errs.push(e.message));
    } });
  const w = dom.window, d = w.document, $ = id => d.getElementById(id), ev = s => w.eval(s);
  await tick(50);

  // ---- 1. save from "Where to allocate": name format, frozen lines, identical re-download
  const kx = ev(`(()=>{for(let k=0;k<K.length;k++)if(sum(K[k][20])+sum(K[k][21])>300&&allocate([k],[...Array(NS).keys()],'auto',cfgNow(),weights(),{pin:{},minSW:0}).length)return k;return 0})()`);   // a SKU that gets lines today
  ev(`PMIN=false;BASKET=[];LS.set('tw_basket',[]);showSku(K[${kx}][0])`);
  $('pSave').click();
  const name = $('svName').value;
  console.log('  suggested name:', name);
  ok(/^\d\d-\d\d-\d\d_[A-Z0-9-]+_[0-9+-]+_\d+$/.test(name), 'name format DD-MM-YY_POC_codes_qty');
  const units = +name.split('_').pop();
  ok($('svBy').value === 'qc.user@snitch.co.in' && $('svBy').readOnly, 'Saved by = logged-in user (read-only)');
  $('svSave').click(); await tick(30);
  ok($('saveDlg').style.display === 'none', 'dialog closes after save');
  const keys = [...store.keys()].filter(k => k.startsWith('alloc:'));
  ok(keys.length === 1, 'one alloc in KV');
  const saved = JSON.parse(store.get(keys[0]).v), sid = keys[0].slice(6);
  ok(saved.lines.length > 0 && Math.abs(saved.lines.reduce((s, l) => s + l.units, 0) - units) === 0, 'saved units = name qty');
  ok(store.get(keys[0]).exp - Date.now() / 1000 > 34.9 * 86400, '35-day expiry set');
  ok(saved.meta.by === 'qc.user@snitch.co.in', 'saved by stored server-side from the login');
  ok(saved.cfg && saved.cfg.sum && saved.cfg.sum.units === units && saved.cfg.sum.storeRows.length > 0 && saved.cfg.catMix === 'sales', 'allocation summary + gap closer saved with the allocation');
  let dl = null; w.downloadCsv = (rows, file) => { dl = { rows, file }; };
  ev(`closeSave();tabGo('saved')`); await tick(30);
  ok(d.querySelectorAll('#savedList tbody tr').length === 1, 'listed in Saved allocations');
  $('savedQ').value = 'zzz-no-match'; $('savedQ').dispatchEvent(new w.Event('input'));
  ok(d.querySelectorAll('#savedList tbody tr').length === 0, 'search filters');
  $('savedQ').value = name.slice(0, 8); $('savedQ').dispatchEvent(new w.Event('input'));
  ok(d.querySelectorAll('#savedList tbody tr').length === 1, 'search by name');
  d.querySelector('#savedList tbody tr button').click(); await tick(20);
  const fresh = ev(`JSON.stringify(allocCsv(SAVE_OUT))`);
  ok(dl && JSON.stringify(dl.rows) === JSON.stringify(saved.csv) && dl.file === name + '.csv', 're-download = saved file');
  ok(JSON.stringify(saved.csv) === fresh, 'saved file = what Download gave at save time');
  console.log('  saved', saved.lines.length, 'lines,', units, 'units; re-download identical');

  // ---- 1b. stock block: saved stock is not offered again until 10:00 IST next day; deleting releases it
  const v0 = JSON.parse(store.get(keys[0]).v);
  ok(v0.res && v0.meta.blk > Date.now() && new Date(v0.meta.blk + 330 * 60000).getUTCHours() === 10, 'block stored, ends 10:00 IST');
  ok(ev('RES.live') && ev('RES.allocs.length') === 1, 'reserved loaded after save');
  ok(!!d.querySelector('.toast') && /blocked/.test(d.querySelector('.toast').textContent), 'save toast');
  const blk = JSON.parse(ev(`(()=>{const sts=[...Array(NS).keys()],o=allocate([${kx}],sts,PMODE,cfgNow(),weights(),{pin:{}}),saved=new Set(SAVE_OUT.flatMap(r=>r.codes||[]));
    const pl=placementPool(${kx}),raw=K[${kx}];let loose=0;for(const z of [0,1])loose+=sum(pl.loose[z]);
    return JSON.stringify({again:o.flatMap(r=>r.codes||[]).filter(c=>saved.has(c)).length,looseNow:loose,looseRaw:sum(raw[20])+sum(raw[21]),unitsA:sum(SAVE_OUT.map(r=>r.units)),unitsB:sum(o.map(r=>r.units))})})()`));
  console.log('  block:', JSON.stringify(blk));
  ok(blk.again === 0 && blk.looseNow <= blk.looseRaw, 'blocked stock not offered again');
  ok(/Inventory blocked/.test(d.querySelector('#savedList').textContent), 'inventory blocked label');
  await tick(5200); ok(!d.querySelector('.toast'), 'toast closes after 5 s');
  // ---- 2. analysis of a past allocation (from TW_ALLOCS_FILE) checked against D.perf
  const pid = ev(`Object.keys((D.perf||{}).a||{})[0]||''`);
  if (pid) {
    const rows = ev(`JSON.stringify(D.perf.a['${pid}'])`), pr = JSON.parse(rows);
    const pairs = [...new Set(pr.map(r => r[0] + '|' + r[1]))].map(x => x.split('|'));
    const lines = pairs.map(([bc, sku]) => ({ bc: +bc, sku, store: 'BC ' + bc, cat: 'SHIRTS', type: 'REPLEN', pack: 'LOOSE', units: 6, ros: 0.2, ev: 3, have: 2, design: 'Solid', colour: 'Navy', sleeve: 'Full' }));
    const meta = { name: 'QC past', date: ev(`(()=>{const a=D.perf.asOf;const t=new Date(Date.parse(a)-13*86400000);return t.toISOString().slice(0,10)})()`), stores: 1, skus: 1, units: lines.length * 6 };
    store.set('alloc:' + pid, { v: JSON.stringify({ meta, lines, csv: ['H'] }), meta, exp: null });
    // B2B tracking: every line ordered and inwarded on the allocation date (inward day 0) -> same numbers as before
    const mk = (inw, ver, st) => ev(`D.b2bm={asOf:D.perf.asOf,window:7,verify:80,a:{'${pid}':{s:{rows:${lines.length},found:${lines.length},units:${lines.length * 6},foundUnits:${lines.length * 6},pct:${ver ? 100 : 40},verified:${ver},qtyExc:0,facExc:0,stage:{0:0,1:0,2:0,3:${lines.length * 6}},label:'inwarded',full:true,orderDays:0,inwDays:${inw},transitDays:${inw}},
      r:${JSON.stringify(lines.map(l => [l.bc, l.sku + '-M', 6, 'SAPL-WH2', 6, 'SAPL-WH2', st, 0, st === 3 ? inw : null, 'ORD1']))}}}}`);
    mk(0, true, 3);
    ev(`loadSaved()`); await tick(30);
    ev(`openSaved('${pid}')`); await tick(30);
    ok(/Engine-verified/.test(d.querySelector('#savedDetail').textContent) && /Ordered as allocated/.test(d.querySelector('#savedDetail').textContent), 'tracking card: verified + ordered as allocated');
    $('savedQ').value = ''; $('savedQ').dispatchEvent(new w.Event('input'));
    ok(/Inwarded/.test(d.querySelector('#savedList').textContent), 'status label in the Saved list');
    ev(`D.b2bm.a['${pid}'].o=[['SO1',${lines[0].bc},'SAPL-WH2',3,18,3,0,2,4,24],['SO2',${lines[0].bc},'SAPL-WH1',2,10,2,0,null,2,10]];renderSaved()`);
    ok(!d.querySelector('#savedList .sorow') && d.querySelector('#savedList .sotog'), 'sale orders collapsed by default, toggle shown when placed');
    ev(`soToggle('${pid}')`);
    ok(d.querySelectorAll('#savedList .sorow tbody tr').length === 2 && /SO2/.test(d.querySelector('#savedList .sorow').textContent) && /In transit/.test(d.querySelector('#savedList .sorow').textContent) && /75\.0%/.test(d.querySelector('#savedList .sorow').textContent) && /18 \/ 24/.test(d.querySelector('#savedList .sorow').textContent), 'expand shows each sale order: match % per store x facility, units, status');
    ev(`soToggle('${pid}')`); ok(!d.querySelector('#savedList .sorow'), 'collapse');
    ev(`D.b2bm.a['${pid}'].o=[]`);
    const sold = pr.reduce((s, r) => s + r[3], 0), shown = d.querySelector('#perfBox .kpi div:nth-child(2) b').textContent.replace(/,/g, '');
    console.log('  analysis', pid, '| sold (D.perf)', sold, '| shown', shown, '| days', ev(`perfCalc(CACHE.get('${pid}'),'${pid}').days`));
    ok(+shown === sold, 'analysis sold = perf rows');
    ok(ev(`perfCalc(CACHE.get('${pid}'),'${pid}').days`) === 14, 'same-period days (alloc date..yesterday)');
    const proj = ev(`sum(perfCalc(CACHE.get('${pid}'),'${pid}').lines.map(l=>l.proj))`);
    ok(Math.abs(proj - lines.length * Math.min(0.2 * 14, 8)) < 1e-6, 'projection = ROS x days, capped at stock');
    ok(!!d.querySelector('#savedDetail svg polyline') && d.querySelectorAll('#savedDetail .bar').length > 0, 'charts drawn');
    // inwarded on day 5: sales before the inward date are not counted, projection covers the 9 days since inward
    mk(5, true, 3); ev(`openSaved('${pid}')`); await tick(30);
    const s5 = pr.filter(r => r[2] >= 5).reduce((s, r) => s + r[3], 0), P5 = JSON.parse(ev(`JSON.stringify((p=>({sold:sum(p.lines.map(l=>l.sold)),proj:sum(p.lines.map(l=>l.proj))}))(perfCalc(CACHE.get('${pid}'),'${pid}')))`));
    console.log('  inward day 5: sold', P5.sold, 'expected', s5, '| proj', P5.proj);
    ok(P5.sold === s5 && Math.abs(P5.proj - lines.length * Math.min(0.2 * 9, 8)) < 1e-6, 'performance measured from the inward date');
    ok(d.querySelector('#savedLines thead tr.fr select[data-c="Status"]'), 'Status filter on lines');
    // in transit: not measured yet
    mk(0, true, 2); ev(`openSaved('${pid}')`); await tick(30);
    ok(ev(`perfCalc(CACHE.get('${pid}'),'${pid}').lines.every(l=>!l.measured&&l.sold===0)`) && d.getElementById('perfBox').style.display === 'none', 'in transit: performance waits for the inward');
    // not matched (< 80 percent of rows in B2B): performance hidden, flagged as another / manual allocation
    mk(0, false, 3); ev(`openSaved('${pid}')`); await tick(30);
    ok(/Not matched/.test(d.querySelector('#savedDetail').textContent) && d.getElementById('perfBox').style.display === 'none', 'not matched: performance hidden');
    // no B2B order at all
    ev(`D.b2bm.a={}`); ev(`openSaved('${pid}')`); await tick(30);
    ok(/No B2B order found/.test(d.querySelector('#savedDetail').textContent) && /Not placed yet/.test(d.querySelector('#savedList').textContent), 'not placed yet');
    ok(!d.querySelector('#savedList .sotog'), 'no expand when not placed');
    mk(0, true, 3); ev(`openSaved('${pid}')`); await tick(30);
    // ---- one sale order: Analyse filtered to that store x facility, feedback -> store rule
    { const bc0 = lines[0].bc, n0 = lines.filter(l => l.bc === bc0).length;
      ev(`D.b2bm.a['${pid}'].o=[['ORD1',${bc0},'SAPL-WH2',${n0},${n0 * 6},3,0,0,${n0},${n0 * 6}]]`);
      ev(`openSO('${pid}','ORD1')`); await tick(40);
      const so = JSON.parse(ev(`JSON.stringify({n:CACHE.get('${pid}~ORD1').lines.length,bcs:[...new Set(CACHE.get('${pid}~ORD1').lines.map(l=>l.bc))],sold:sum(perfCalc(CACHE.get('${pid}~ORD1'),'${pid}~ORD1').lines.map(l=>l.sold))})`));
      const soldBc = pr.filter(r => r[0] === bc0).reduce((x, r) => x + r[3], 0);
      console.log('  SO view:', JSON.stringify(so), '| sold at that store', soldBc);
      ok(so.n === n0 && so.bcs.length === 1 && so.bcs[0] === bc0 && so.sold === soldBc, 'SO view = that store x facility only');
      ok(/Sale order ORD1/.test(d.querySelector('#savedDetail').textContent) && /whole allocation/.test(d.querySelector('#savedDetail').textContent), 'SO header + back link');
      ev(`soFeedback('${pid}','ORD1')`); await tick(10);
      $('fbText').value = 'navy does not move here'; $('fbText').dispatchEvent(new w.Event('input'));
      $('fbType').value = 'colour'; $('fbType').dispatchEvent(new w.Event('change'));
      const fv = $('fbVal').options[0] && $('fbVal').options[0].value, soCols = JSON.parse(ev(`JSON.stringify([...new Set(CACHE.get('${pid}~ORD1').lines.map(l=>l.colour))].filter(Boolean).sort())`));
      ok(!!fv && JSON.stringify([...$('fbVal').options].map(o => o.value)) === JSON.stringify(soCols), 'value list = colours in this SO only');
      d.querySelector('#fbExp button[data-d="30"]').click();
      $('fbSave').click(); await tick(40);
      const fk = [...store.keys()].filter(k => k.startsWith('rule:')).find(k => store.get(k).meta.so === 'ORD1');
      const fm = fk && store.get(fk).meta;
      ok(fm && fm.type === 'colour' && fm.value === fv && +fm.bc === bc0 && fm.allocName === 'QC past' && fm.exp > Date.now() / 1000 + 29 * 86400 && !store.get(fk).exp, 'feedback saved as a store rule (SO, allocation name, 30-day expiry in metadata)');
      ok(/ORD1/.test(d.querySelector('#rulesBox').textContent), 'feedback listed in Store rules with its SO');
      const si0 = ev(`S.findIndex(s=>s[0]===${bc0})`);
      ok(ev(`(()=>{const k=K.findIndex(a=>W[a[10]]==='${fv}'&&(!'${fm&&fm.cat||''}'||CATS[a[1]]==='${fm&&fm.cat||''}'));const h=ruleHit(${si0},k);return !!(h&&h.block&&h.block.so==='ORD1')})()`), 'engine follows the feedback rule at that store');
      ev(`RULES.push({id:'lessx1',meta:{bc:${bc0},type:'less',attr:'colour',value:'Black',store:'x'}});indexRules()`);
      ok(ev(`(()=>{const k=K.findIndex(a=>W[a[10]]==='Black');const h=ruleHit(${si0},k);return !!(h&&h.less)})()`), 'send less by attribute value');
      ev(`RULES=RULES.filter(r=>r.id!=='lessx1');indexRules()`);
      // the allocation is deleted: the rule stays, keeps working and stays listed with the allocation name
      const keep = store.get('alloc:' + pid); ev(`delSaved('${pid}')`); await tick(40);
      ok(!store.has('alloc:' + pid) && store.has(fk), 'rule kept after the allocation is deleted');
      ev(`loadRules()`); await tick(30);
      ok(/QC past/.test(d.querySelector('#rulesBox').textContent), 'listed with the allocation name after delete');
      // expired rules stay listed (marked), the engine ignores them
      ev(`RULES.push({id:'oldx01',meta:{bc:${bc0},type:'colour',value:'Navy',store:'x',text:'old',created:Date.now()-90*864e5,exp:Math.floor(Date.now()/1000)-86400}});indexRules();renderRules()`);
      ok(/expired/.test(d.querySelector('#rulesBox').textContent) && ev(`(RULE_BC.get(${bc0})||[]).every(r=>r.id!=='oldx01')`), 'expired rule listed, not applied');
      ev(`RULES=RULES.filter(r=>r.id!=='oldx01');indexRules();renderRules()`);
      // restore for the next checks: the allocation back, the feedback rule removed
      store.set('alloc:' + pid, keep); store.delete(fk); ev(`RULES=RULES.filter(r=>(r.meta||{}).so!=='ORD1');indexRules();renderRules();loadSaved()`); await tick(30);
      ev(`openSaved('${pid}')`); await tick(30); }
    ok(d.querySelectorAll('#savedLines tbody tr').length === lines.length, 'lines table');
  } else console.log('  (no D.perf in this build: analysis numbers not checked)');

  // ---- 2b. Download SO: register moves forward; a saved allocation keeps its SO codes
  { let so1 = null, so2 = null, so3 = null; w.downloadCsv = (rows, file) => { if (/_SO\.csv$/.test(file)) { if (!so1) so1 = rows; else if (!so2) so2 = rows; else so3 = rows } };
    // a saved fresh run (store x facility SOs of 15+ units), saved straight through the worker
    ev(`R.scope='filtered';R.units='auto';R.cat='both';runUI();document.getElementById('aRun').click()`);
    const fr = await (await worker.fetch(new Request('https://t/api/allocs', { method: 'POST', body: ev(`(()=>{const sub=LAST.filter(r=>new Set(LAST.map(x=>x.si).slice(0,1e9)).size&&[...new Set(LAST.map(x=>x.si))].slice(0,10).includes(r.si));window.SUB=sub;return JSON.stringify({meta:{name:'QC SO',date:istDate(),poc:'MULTI',stores:1,skus:1,units:1,by:'qc'},lines:freezeLines(sub),csv:allocCsv(sub)})})()`) }), env)).json();   // 10 stores: under the worker's size limit
    const soId = fr.id, soCsv = JSON.parse(ev(`JSON.stringify(allocCsv(SUB))`));
    ok(!!soId, 'QC allocation saved for the SO test');
    w.eval(`SAVED.unshift({id:'${soId}',meta:{name:'QC SO'}})`);
    await w.redownloadSO(soId); await tick(20); await w.redownloadSO(soId); await tick(20);
    const reg1 = JSON.parse(store.get('so:register').v).max;
    w.SO_CSV = soCsv; await w.eval(`downloadSO(SO_CSV,'unsaved')`); await tick(20);
    const reg2 = JSON.parse(store.get('so:register').v).max, code = r => r && r[1] ? r[1].split(',')[0] : '';
    const num = c => +String(c).slice(-5);
    console.log('  SO:', JSON.stringify({ rows: so1 && so1.length - 1, code1: code(so1), same: JSON.stringify(so1) === JSON.stringify(so2), unsaved: code(so3), reg1, reg2 }));
    ok(so1 && so1.length > 1 && so1[0].split(',').length === 79, 'SO file: 79 columns');
    ok(JSON.stringify(so1) === JSON.stringify(so2), 'saved allocation: re-download gives the same SO file');
    ok(num(code(so1)) > ev('D.so.b2bMax') && reg2 > reg1 && num(code(so3)) > num(code(so1)), 'SO numbers above the B2B max; register moves forward; a new download gets new numbers');
    const del = await worker.fetch(new Request('https://t/api/allocs/' + soId + '/so', { method: 'PUT', body: JSON.stringify({ rows: ['x'] }) }), env);
    ok(del.status === 409, 'an issued SO file cannot be overwritten'); }

  // ---- 3. remark -> rule -> engine follows it
  ev(`openSaved('${sid}')`); await tick(30);
  { const tabs = [...d.querySelectorAll('#savedDetail [data-r="svtab"] label')].map(l => l.textContent).join('|');
    const vis = () => [...d.querySelectorAll('#savedDetail [data-sv]')].filter(x => x.style.display !== 'none').map(x => x.dataset.sv).join();
    const v0 = vis(); const inp = d.querySelector('#savedDetail [data-r="svtab"] input[value="sum"]'); inp.checked = true; inp.onchange();
    const v1 = vis(), sumOk = /Allocation summary/.test(d.querySelector('#savedDetail [data-sv="sum"]').textContent) && !!d.querySelector('#savedDetail [data-sv="sum"] .fillbar');
    const b = d.querySelector('#savedDetail [data-r="svtab"] input[value="perf"]'); b.checked = true; b.onchange();
    console.log('  saved tabs:', JSON.stringify({ tabs, v0, v1, sumOk }));
    ok(tabs === 'Performance|Summary|Breakdown|Lines & remarks' && v0 === 'perf' && v1 === 'sum' && sumOk, 'saved view: tabs show one section at a time; Summary has the saved gap closer'); }
  const li = ev(`CACHE.get('${sid}').lines.findIndex(l=>l.sleeve&&l.sleeve!=='Unknown')`);
  ok(li >= 0, 'a line with a sleeve');
  const L = JSON.parse(ev(`JSON.stringify(CACHE.get('${sid}').lines[${li}])`));
  ev(`remarkForm('${sid}',${li})`);
  const tx = $('rmText'); tx.value = L.sleeve.toLowerCase() + " sleeve doesn't work here"; tx.dispatchEvent(new w.Event('input'));
  ok($('rmType').value === 'sleeve', 'free text suggests the sleeve rule (got ' + $('rmType').value + ')');
  // expiry: shortcut buttons + date picker
  const eb = [...d.querySelectorAll('.exp button')];
  ok(eb.length === 4 && eb.find(x => x.dataset.d === '90').classList.contains('on') && /90 days/.test($('rmExp').textContent), 'expiry defaults to 90 days');
  eb.find(x => x.dataset.d === '7').click(); ok(/7 days/.test($('rmExp').textContent), '1 week shortcut');
  eb.find(x => x.dataset.d === '0').click(); ok(/until removed/.test($('rmExp').textContent), 'until removed shortcut');
  { const t = new Date(Date.now() + 19800e3 + 45 * 864e5).toISOString().slice(0, 10); $('rmDate').value = t; $('rmDate').dispatchEvent(new w.Event('change'));
    ok(/45 days/.test($('rmExp').textContent) && !eb.some(x => x.classList.contains('on')), 'date picker sets 45 days'); }
  ok(d.querySelector('#savedLines thead tr.fr select[data-c="Category"]') && d.querySelector('#savedLines tbody .skuhov'), 'saved lines: SKU hover + Category filter');
  $('rmSave').click(); await tick(30);
  const rk = [...store.keys()].filter(k => k.startsWith('rule:'));
  ok(rk.length === 1 && store.get(rk[0]).meta.type === 'sleeve' && store.get(rk[0]).meta.value === L.sleeve && store.get(rk[0]).meta.exp && Math.abs(store.get(rk[0]).meta.exp - Date.now() / 1000 - 45 * 86400) < 86400 * 1.1 && /QC past|/.test(store.get(rk[0]).meta.allocName || ''), 'rule stored with the picked expiry (in metadata, kept after it expires)');
  ok(d.querySelectorAll('#savedLines .chip.rule').length >= 1 && d.querySelectorAll('#rulesBox tbody tr').length === 1, 'rule shown on the line and in Store rules');
  const si = ev(`S.findIndex(s=>s[0]===${L.bc})`);
  const chk = JSON.parse(ev(`(()=>{const ks=[...Array(K.length).keys()].filter(k=>CATS[K[k][1]]==='${L.cat}'&&W[K[k][47]]==='${L.sleeve}'&&poolTot(k)>0).slice(0,60);
    const out=allocate(ks,[${si}],'auto',cfgNow(),weights(),{minSW:0});return JSON.stringify({lines:out.length,skipped:out.ruleSkips.length})})()`));
  console.log('  after rule "' + L.sleeve + ' sleeve" at BC', L.bc, ':', JSON.stringify(chk));
  ok(chk.lines === 0 && chk.skipped > 0, 'engine skips the rule\'s lines at that store');
  ok(ev(`allocate([${kx}],[...Array(NS).keys()],PMODE,cfgNow(),weights(),{pin:{}}).every(r=>!(r.si===${si}&&W[K[r.k][47]]==='${L.sleeve}'&&CATS[K[r.k][1]]==='${L.cat}'))`), 'no line for the store breaks the rule');
  // stock still balances with rules on (no over-allocation, codes unique)
  const bal = ev(`(()=>{const ks=Object.keys(POOL).map(Number).slice(0,200),sts=[...Array(NS).keys()],{m}=budgets(sts),out=allocate(ks,sts,'fresh',cfgNow(),weights(),{fresh:true,budget:m});
    const u=new Map(),codes=new Set();let bad=0;for(const r of out){if(r.packType==='PREPACK'){for(const c of r.codes){if(codes.has(c))bad++;codes.add(c)}const kk=r.k+'p'+r.z;u.set(kk,(u.get(kk)||0)+r.packs)}else r.split.forEach((x,i)=>{const kk=r.k+'|'+r.z+'|'+i;u.set(kk,(u.get(kk)||0)+x)})}
    for(const [kk,v] of u){const pl=freshPool(+kk.split(/[p|]/)[0]);if(kk.includes('p')){if(v>pl.packs[+kk.split('p')[1]])bad++}else{const [k,z,i]=kk.split('|').map(Number);if(v>pl.loose[z][i])bad++}}
    return bad})()`);
  ok(bal === 0, 'no over-allocation with rules on');
  // sku rule + less rule
  const k2 = ev(`(()=>{const o=allocate([...Array(K.length).keys()].filter(k=>poolTot(k)>50).slice(0,80),[${si}],'auto',cfgNow(),weights(),{minSW:0});return o.length?o[0].k:-1})()`);
  if (k2 >= 0) {
    ev(`RULES.push({id:'t1',meta:{bc:${L.bc},type:'sku',sku:K[${k2}][0]}});indexRules()`);
    ok(ev(`allocate([${k2}],[${si}],'auto',cfgNow(),weights(),{minSW:0}).length`) === 0, "don't-send-SKU rule");
    ev(`RULES=RULES.filter(r=>r.id!=='t1');indexRules()`);
    const sim = JSON.parse(ev(`JSON.stringify([...simSet(K[${k2}][0])])`));
    ev(`RULES.push({id:'t2',meta:{bc:${L.bc},type:'similar',sku:K[${k2}][0]}});indexRules()`);
    const simOut = JSON.parse(ev(`JSON.stringify(allocate([...Array(K.length).keys()].filter(k=>poolTot(k)>0),[${si}],'auto',cfgNow(),weights(),{minSW:0}).map(r=>K[r.k][0]))`));
    ok(sim.length > 1 && !simOut.some(c => sim.includes(c)), "don't-send-similar rule skips the SKU and its " + (sim.length - 1) + ' similar SKUs');
    console.log('  similar rule: blocked', sim.length, 'SKUs; store got', simOut.length, 'other lines');
    ev(`RULES=RULES.filter(r=>r.id!=='t2');indexRules()`);
    ok(ev(`allocate([${k2}],[${si}],'auto',cfgNow(),weights(),{minSW:0}).length`) > 0, 'line back once the rule is removed');
  }
  const kr = ev(`(()=>{for(let k=0;k<K.length;k++){if(poolTot(k)<30)continue;for(let s=0;s<NS;s++){if(!STOCK[s*K.length+k])continue;const o=allocate([k],[s],'replen',cfgNow(),weights(),{minSW:0});if(o.length&&o[0].packType==='LOOSE'&&o[0].units>=4)return [k,s,o[0].units]}}return null})()`);
  if (kr) {
    ev(`RULES.push({id:'t2',meta:{bc:S[${kr[1]}][0],type:'less',sku:K[${kr[0]}][0]}});indexRules()`);
    const half = ev(`(()=>{const o=allocate([${kr[0]}],[${kr[1]}],'replen',cfgNow(),weights(),{minSW:0});return o.length?o[0].units:0})()`);
    console.log('  send-less replen units', kr[2], '->', half);
    ok(half < kr[2], 'send-less reduces replen quantity');
    ev(`RULES=RULES.filter(r=>r.id!=='t2');indexRules()`);
  }
  // remove the stored rule through the UI
  d.querySelector('#rulesBox tbody tr button').click(); await tick(30);
  ok([...store.keys()].filter(k => k.startsWith('rule:')).length === 0 && ev('RULES.length') === 0, 'rule removed');
  // store health chip
  ev(`RULES.push({id:'t3',meta:{bc:${L.bc},type:'colour',value:'Navy',cat:'SHIRTS'}});indexRules()`);
  ok(/1 store rule/.test(ev(`storeRuleChip(${si})`)), 'store rule chip');
  // delete saved allocation -> its block is released
  await worker.fetch(new Request('https://t/api/rules', { method: 'POST', body: JSON.stringify({ bc: 66, type: 'note', text: 'kept-remark-qc', alloc: sid, allocName: 'QC-KEEP', days: 30 }) }), env);
  ev(`delSaved('${sid}')`); await tick(30);
  ok(![...store.keys()].includes('alloc:' + sid), 'saved allocation deleted');
  { const rk2 = [...store.keys()].filter(k => k.startsWith('rule:') && store.get(k).meta.alloc === sid && store.get(k).meta.text === 'kept-remark-qc');
    ev(`loadRules()`); await tick(30);
    ok(rk2.length === 1 && store.has(rk2[0]) && !store.get(rk2[0]).exp && /kept-remark-qc/.test(d.querySelector('#rulesBox').textContent) && /QC-KEEP/.test(d.querySelector('#rulesBox').textContent),
      'line remark kept (no KV expiry) and still listed after its allocation is deleted'); }
  ok(ev('RES.allocs.length') === 0 && ev('RES.codes.size') === 0, 'block released on delete');
  // expired block is ignored
  { const v = JSON.parse(store.get(keys[0]) ? store.get(keys[0]).v : '{}'); }
  store.set('alloc:expired01', { v: JSON.stringify({ meta: { name: 'old', blk: Date.now() - 1000 }, lines: [], res: { loose: [['X', 0, [9]]], codes: ['PP6-X-1'], fso: [] } }), meta: { name: 'old', blk: Date.now() - 1000 }, exp: null });
  ev('loadReserved()'); await tick(30); ok(ev('RES.allocs.length') === 0, 'expired block ignored');
  // Cloudflare Access: email from the header, or from the CF_Authorization token
  { const tok = 'x.' + Buffer.from(JSON.stringify({ email: 'merch@snitch.co.in' })).toString('base64url') + '.y';
    const me1 = await (await worker.fetch(new Request('https://t/api/me', { headers: { 'Cf-Access-Authenticated-User-Email': 'a@snitch.co.in' } }), env)).json();
    const me2 = await (await worker.fetch(new Request('https://t/api/me', { headers: { Cookie: 'x=1; CF_Authorization=' + tok } }), env)).json();
    ok(me1.user === 'a@snitch.co.in' && me2.user === 'merch@snitch.co.in', 'Access login email read (header and token)'); }
  // worker rejects bad input
  const bad = await worker.fetch(new Request('https://t/api/rules', { method: 'POST', body: JSON.stringify({ bc: 'x', type: 'drop' }) }), env);
  ok(bad.status === 400, 'worker rejects a bad rule');

  console.log('\nerrors:', errs.length, errs.slice(0, 3), '| failed checks:', fails.length ? fails : 'none');
  process.exit(errs.length || fails.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
