import * as E from './engine.js';

/* global Papa, Chart, ML */
const $ = (s) => document.querySelector(s);
const inr = (v) => '₹' + Math.round(v).toLocaleString('en-IN');
const fmt = (v, d = 0) => Number(v).toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d });
const pct = (v) => Math.round(v * 100) + '%';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const shortDate = (dn) => new Date(dn * 864e5).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const RISK_COLOR = { High: '#dc2626', Medium: '#d97706', Low: '#059669' };
const MODEL_KEY = 'stocksense-model-v1';

const app = { S: null, model: null, A: null, BT: null, H: 7, cat: '', q: '', pid: null, whatIf: 0, trainMs: null, trainRows: 0, charts: {} };

// ------------------------------------------------------------------ loading
function overlay(title, sub = '') {
  $('#overlay').classList.toggle('hidden', !title);
  if (title) { $('#overlay-title').textContent = title; $('#overlay-sub').textContent = sub; }
}
function status(text, ready) { $('#status-text').textContent = text; $('#status').classList.toggle('ready', !!ready); }

const parseText = (text) => Papa.parse(text, { header: true, skipEmptyLines: true }).data;
const parseFile = (file) => new Promise((res, rej) => Papa.parse(file, { header: true, skipEmptyLines: true, complete: (r) => res(r.data), error: rej }));

function trainInWorker(X, y) {
  return new Promise((resolve, reject) => {
    const w = new Worker('js/train.worker.js');
    const t0 = Date.now();
    const timer = setInterval(() => overlay('Training random forest…', `${X.length} sampled rows · ${E.RF_OPTIONS.nEstimators} trees · ${Math.round((Date.now() - t0) / 1000)}s`), 500);
    w.onmessage = (e) => { clearInterval(timer); w.terminate(); e.data.error ? reject(new Error(e.data.error)) : resolve(e.data); };
    w.onerror = (e) => { clearInterval(timer); w.terminate(); reject(new Error(e.message)); };
  });
}

async function run(sales, inventory, calendar, forceTrain = false) {
  overlay('Cleaning & joining data…');
  await new Promise((r) => setTimeout(r, 30));
  app.S = E.prepare(sales, inventory, calendar);
  const sig = E.dataSignature(sales);
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(MODEL_KEY) || 'null'); } catch { cached = null; }
  if (!forceTrain && !(cached && cached.sig === sig)) {
    // Pre-trained model shipped for the sample data (built by tools/train-model.mjs with the same engine code)
    try { const pre = await (await fetch('model/model.json')).json(); if (pre.sig === sig) cached = pre; } catch { /* none shipped */ }
  }
  if (!forceTrain && cached && cached.sig === sig) {
    app.model = ML.RandomForestRegression.load(cached.json);
    app.trainMs = cached.ms; app.trainRows = cached.rows;
  } else {
    const ts = E.buildTrainingSet(app.S);
    const { json, ms } = await trainInWorker(ts.X, ts.y);
    app.model = ML.RandomForestRegression.load(json);
    app.trainMs = ms; app.trainRows = ts.X.length;
    try { localStorage.setItem(MODEL_KEY, JSON.stringify({ sig, json, ms, rows: ts.X.length })); } catch { /* quota: skip cache */ }
  }
  overlay('Forecasting & backtesting…');
  await new Promise((r) => setTimeout(r, 30));
  app.A = E.analyze(app.S, app.model);
  app.BT = E.backtest(app.S, app.A);
  if (!app.pid || !app.S.products.some((p) => p.id === app.pid)) app.pid = app.S.products[0].id;
  setupFilters();
  renderAll();
  status(`Model ready · WAPE ${pct(app.A.wapeML)}`, true);
  overlay(null);
}

// ------------------------------------------------------------------ recommendations
function itemOf(pid) { return app.A.items.find((i) => i.p.id === pid); }
function recFor(item, H = app.H, ov = null) {
  const preds = E.forecastFuture(app.S, app.model, item, ov);
  return { preds, rec: E.recommend(item.p, preds.map((r) => r.ml), item.accML.sigRel, H) };
}
function allRecs() {
  return app.A.items.map((item) => ({ item, ...recFor(item) }));
}

// ------------------------------------------------------------------ dashboard
function setupFilters() {
  const sel = $('#cat-filter');
  sel.innerHTML = '<option value="">All categories</option>' + app.S.categories.map((c) => `<option>${esc(c)}</option>`).join('');
  sel.value = app.cat;
  $('#product-select').innerHTML = app.S.products.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} — ${esc(p.category)}</option>`).join('');
  $('#product-select').value = app.pid;
}

function riskBar(r, level) {
  return `<div class="riskbar"><div class="track"><div class="fill" style="width:${Math.max(2, r * 100)}%;background:${RISK_COLOR[level]}"></div></div><span>${pct(r)}</span></div>`;
}

function upcomingEvents(H) {
  const out = [];
  for (let dn = app.S.lastDn + 1; dn <= app.S.lastDn + H; dn++) {
    const c = app.S.cal.get(dn);
    if (!c) continue;
    const evs = [];
    if (c.promoEvent) evs.push({ name: c.promoEvent, cls: '', detail: `${[...c.promoCats].join(', ')} · ${c.promoDisc}% off` });
    if (c.festName) evs.push({ name: c.festName, cls: 'fest', detail: c.festPhase === 'Festival Day' ? 'Festival day' : 'Festival build-up' });
    if (c.holidayName && c.holidayName !== c.festName) evs.push({ name: c.holidayName, cls: 'hol', detail: 'Public holiday' });
    if (c.other) evs.push({ name: c.other, cls: 'hol', detail: 'Event' });
    for (const e of evs) {
      const prev = out.find((o) => o.name === e.name && o.to === dn - 1);
      if (prev) { prev.to = dn; if (e.detail === 'Festival day') prev.detail = 'Build-up → festival day'; } else out.push({ ...e, from: dn, to: dn });
    }
  }
  return out;
}

function renderDashboard() {
  const H = app.H;
  $('#asof').textContent = `Stock position as of ${E.toISO(app.S.lastDn)} · forecasting ${shortDate(app.S.lastDn + 1)} – ${shortDate(app.S.lastDn + H)}`;
  let recs = allRecs();
  const high = recs.filter((r) => r.rec.level === 'High');

  $('#alert-banner').innerHTML = high.length
    ? `<div class="alert"><div class="icon">!</div><div><b>${high.length} product${high.length > 1 ? 's have' : ' has'} a high chance of running out</b> before the next delivery cycle. Order today:</div>
       ${high.sort((a, b) => b.rec.riskH - a.rec.riskH).map((r) => `<span class="chip" data-pid="${esc(r.item.p.id)}">${esc(r.item.p.name)} · ${pct(r.rec.riskH)}</span>`).join('')}</div>`
    : '';

  const sum = (f) => recs.reduce((s, r) => s + f(r), 0);
  const excessCount = recs.filter((r) => r.rec.excessUnits > 0).length;
  $('#kpis').innerHTML = [
    kpi('High-risk products', high.length, `${recs.filter((r) => r.rec.level === 'Medium').length} more at medium risk`, high.length ? 'high' : 'good'),
    kpi('Revenue at risk', inr(sum((r) => r.rec.revenueAtRisk)), 'expected lost sales if nothing is ordered', 'med'),
    kpi('Recommended orders', inr(sum((r) => r.rec.orderValue)), `${recs.filter((r) => r.rec.order > 0).length} product(s) · at cost`, 'accent'),
    kpi('Excess stock', inr(sum((r) => r.rec.excessValue)), `${excessCount} product${excessCount === 1 ? '' : 's'} · at cost`, excessCount ? 'med' : 'good'),
    kpi('Forecast error (WAPE)', pct(app.A.wapeML), `moving-average baseline: ${pct(app.A.wapeMA)}`, 'good'),
  ].join('');

  const evs = upcomingEvents(H);
  $('#events-card').innerHTML = `<div class="card-head"><h2>Coming up in the next ${H} days</h2><span class="muted small">Calendar events the forecast already accounts for</span></div>` +
    (evs.length ? `<div class="events">${evs.map((e) => `<div class="event ${e.cls}"><b>${esc(e.name)}</b> <span class="when">${shortDate(e.from)}${e.to > e.from ? '–' + shortDate(e.to) : ''}</span><div class="small muted">${esc(e.detail)}</div></div>`).join('')}</div>` : '<div class="muted">No holidays, festivals or sale events.</div>');

  recs = recs.filter((r) => (!app.cat || r.item.p.category === app.cat) && (!app.q || r.item.p.name.toLowerCase().includes(app.q)));
  const order = { High: 0, Medium: 1, Low: 2 };
  const pri = [...recs].sort((a, b) => order[a.rec.level] - order[b.rec.level] || b.rec.revenueAtRisk - a.rec.revenueAtRisk || b.rec.riskH - a.rec.riskH);
  $('#priority-table').innerHTML = `<thead><tr><th>#</th><th>Product</th><th class="num">On hand</th><th class="num">On order</th><th class="num">Forecast ${H}d</th><th class="num">Days of cover</th><th>Stock-out risk</th><th class="num">Order now</th><th class="num">Risk after order</th><th class="num">Revenue at risk</th><th>Priority</th></tr></thead><tbody>` +
    (pri.map((r, i) => `<tr class="click" data-pid="${esc(r.item.p.id)}"><td class="muted">${i + 1}</td>
      <td><div class="pname">${esc(r.item.p.name)}</div><div class="pcat">${esc(r.item.p.category)} · lead time ${r.rec.L}d</div></td>
      <td class="num">${fmt(r.item.p.onHand)}</td><td class="num">${fmt(r.item.p.onOrder)}</td>
      <td class="num">${fmt(r.rec.muH)} <span class="muted small">±${fmt(r.rec.highH - r.rec.muH)}</span></td>
      <td class="num">${fmt(r.rec.daysCover, 1)}</td><td>${riskBar(r.rec.riskH, r.rec.level)}</td>
      <td class="num ${r.rec.order ? 'order' : 'muted'}">${r.rec.order ? fmt(r.rec.order) : '—'}</td>
      <td class="num">${pct(r.rec.riskAfter)}</td><td class="num">${r.rec.revenueAtRisk >= 1 ? inr(r.rec.revenueAtRisk) : '—'}</td>
      <td><span class="badge ${r.rec.level}">${r.rec.level}</span></td></tr>`).join('') || '<tr><td colspan="11" class="empty">No products match.</td></tr>') + '</tbody>';

  const ex = recs.filter((r) => r.rec.excessUnits > 0).sort((a, b) => b.rec.excessValue - a.rec.excessValue);
  $('#excess-table').innerHTML = `<thead><tr><th>Product</th><th class="num">On hand</th><th class="num">Forecast ${H}d</th><th class="num">Days of cover</th><th class="num">Surplus units</th><th class="num">Value at cost</th><th>Suggested action</th></tr></thead><tbody>` +
    (ex.map((r) => `<tr class="click" data-pid="${esc(r.item.p.id)}"><td><div class="pname">${esc(r.item.p.name)}</div><div class="pcat">${esc(r.item.p.category)} · shelf life ${r.item.p.shelf}d</div></td>
      <td class="num">${fmt(r.item.p.onHand)}</td><td class="num">${fmt(r.rec.muH)}</td><td class="num">${fmt(r.rec.daysCover, 1)}</td>
      <td class="num"><b>${fmt(r.rec.excessUnits)}</b></td><td class="num">${inr(r.rec.excessValue)}</td>
      <td>${r.rec.isWaste ? 'Likely to expire — mark down now' : 'Pause reorders; consider a promotion'}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No excess inventory detected.</td></tr>') + '</tbody>';
}

function kpi(label, value, sub, cls = '') {
  return `<div class="kpi ${cls}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
}

// ------------------------------------------------------------------ product
function chart(id, cfg) {
  app.charts[id]?.destroy();
  app.charts[id] = new Chart(document.getElementById(id), cfg);
}

function renderProduct() {
  const item = itemOf(app.pid);
  if (!item) return;
  const { p } = item;
  const H = app.H;
  const ov = app.whatIf ? { promoDisc: app.whatIf } : null;
  const { preds, rec } = recFor(item, H, ov);
  const base = ov ? recFor(item, H).rec : null;

  $('#product-kpis').innerHTML = [
    kpi(`Expected demand · ${H} days`, fmt(rec.muH), `likely ${fmt(rec.lowH)}–${fmt(rec.highH)} units${base ? ` · ${rec.muH >= base.muH ? '+' : ''}${fmt(rec.muH - base.muH)} vs no promo` : ''}`, 'accent'),
    kpi('Recommended order', rec.order ? fmt(rec.order) + ' units' : 'None', rec.order ? `${inr(rec.orderValue)} at cost · arrives in ${rec.L}d` : `stock covers the next ${rec.P} days`, rec.order ? 'accent' : 'good'),
    kpi('Stock-out risk', `${pct(rec.riskH)} → ${pct(rec.riskAfter)}`, `before the next delivery cycle (${rec.P}d) · now → after order`, rec.level === 'High' ? 'high' : rec.level === 'Medium' ? 'med' : 'good'),
    kpi('Stock position', `${fmt(p.onHand)} <span class="small muted">+${fmt(p.onOrder)} on order</span>`, `${fmt(rec.daysCover, 1)} days of cover`, ''),
    kpi(rec.isWaste ? 'Expected waste' : 'Excess stock', rec.excessUnits ? fmt(rec.excessUnits) + ' units' : 'None', rec.excessUnits ? `${inr(rec.excessValue)} at cost` : 'stock is in line with demand', rec.excessUnits ? 'med' : 'good'),
  ].join('');

  // Main chart: 42 days of history + forecast horizon
  const histFrom = app.S.lastDn - 41;
  const futN = Math.min(Math.max(H, 21), item.futDns.length);
  const dns = []; for (let dn = histFrom; dn <= app.S.lastDn + futN; dn++) dns.push(dn);
  const actual = dns.map((dn) => (dn <= app.S.lastDn ? p.rec[dn - p.startDn]?.units ?? null : null));
  const stockout = dns.map((dn) => (dn <= app.S.lastDn && p.rec[dn - p.startDn]?.stockout));
  const fit = dns.map((dn) => { const k = dn - app.S.testStart; return k >= 0 && dn <= app.S.lastDn ? item.hist[k].ml : null; });
  const fc = dns.map((dn) => (dn > app.S.lastDn ? preds[dn - app.S.lastDn - 1]?.ml ?? null : dn === app.S.lastDn ? actual.at(dns.indexOf(dn)) : null));
  const sig = item.accML.sigRel;
  const band = (sgn) => dns.map((dn) => { const m = dn > app.S.lastDn ? preds[dn - app.S.lastDn - 1]?.ml : null; return m == null ? null : Math.max(0, m + sgn * 1.2816 * Math.sqrt(Math.max((sig * m) ** 2, m))); });
  // projected stock with and without the recommended order
  const proj = (withOrder) => {
    let s = p.onHand;
    return dns.map((dn) => {
      if (dn < app.S.lastDn || dn > app.S.lastDn + H) return null;
      if (dn === app.S.lastDn) return s;
      const d = dn - app.S.lastDn;
      if (d === rec.L) s += p.onOrder + (withOrder ? rec.order : 0);
      s = Math.max(0, s - (preds[d - 1]?.ml || 0));
      return s;
    });
  };
  $('#chart-title').textContent = `${p.name} — demand & stock outlook`;
  chart('product-chart', {
    data: {
      labels: dns.map(shortDate),
      datasets: [
        { type: 'bar', label: 'Actual sales', data: actual, backgroundColor: stockout.map((s) => (s ? '#f4a4a4' : '#c7cbe0')), borderRadius: 3, order: 5 },
        { type: 'line', label: 'Model (backtest)', data: fit, borderColor: '#818cf8', borderDash: [5, 4], pointRadius: 0, borderWidth: 1.5, order: 3 },
        { type: 'line', label: 'Forecast high', data: band(1), borderColor: 'transparent', pointRadius: 0, fill: false, order: 4 },
        { type: 'line', label: 'Forecast range (80%)', data: band(-1), borderColor: 'transparent', backgroundColor: 'rgba(79,70,229,.13)', pointRadius: 0, fill: '-1', order: 4 },
        { type: 'line', label: 'Forecast', data: fc, borderColor: '#4f46e5', borderWidth: 2.5, pointRadius: 0, tension: 0.25, order: 2 },
        { type: 'line', label: 'Projected stock (no new order)', data: proj(false), borderColor: '#dc2626', borderWidth: 1.5, borderDash: [2, 3], pointRadius: 0, yAxisID: 'y2', order: 1 },
        { type: 'line', label: 'Projected stock (with recommended order)', data: proj(true), borderColor: '#059669', borderWidth: 2, pointRadius: 0, yAxisID: 'y2', order: 1 },
      ],
    },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { boxWidth: 12, filter: (l) => l.text !== 'Forecast high' } },
        tooltip: { callbacks: { label: (c) => (c.raw == null || c.dataset.label === 'Forecast high' ? null : `${c.dataset.label}: ${fmt(c.raw, 1)}`) } } },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 14 } },
        y: { beginAtZero: true, title: { display: true, text: 'Units / day' } },
        y2: { beginAtZero: true, position: 'right', grid: { display: false }, title: { display: true, text: 'Units in stock' } } },
    },
  });

  const ex = E.explain(app.model, p, preds, H);
  $('#explain-text').textContent = E.explanationText(p, rec, ex, H);
  const drv = ex.drivers.slice(0, 6);
  chart('driver-chart', {
    type: 'bar',
    data: { labels: drv.map((d) => d.key), datasets: [{ label: `Effect on ${H}-day demand (units)`, data: drv.map((d) => Math.round(d.delta)), backgroundColor: drv.map((d) => (d.delta >= 0 ? '#6366f1' : '#f59e0b')), borderRadius: 5 }] },
    options: { indexAxis: 'y', maintainAspectRatio: false, plugins: { legend: { display: false }, title: { display: true, text: drv.length ? `What moves the ${H}-day forecast (units)` : 'No special drivers — demand is at its normal level', color: '#6b7189', font: { weight: 500 } } },
      scales: { x: { grid: { color: '#f0f1f6' } }, y: { grid: { display: false } } } },
  });

  const bt = app.BT.rows.find((r) => r.p.id === p.id);
  $('#product-track').innerHTML = bt ? `
    <div class="track-grid">
      <div class="cell"><div class="t">Forecast error · ML</div><div class="v">${pct(bt.accML.wape)}</div></div>
      <div class="cell"><div class="t">Moving-average error</div><div class="v">${pct(bt.accMA.wape)}</div></div>
      <div class="cell"><div class="t">Avg error / day</div><div class="v">${fmt(bt.accML.mae, 1)} units</div></div>
      <div class="cell"><div class="t">Stock-out days · actual</div><div class="v">${bt.hist.stockoutDays}</div></div>
      <div class="cell"><div class="t">Stock-out days · advisor</div><div class="v ${bt.ml.stockoutDays < bt.hist.stockoutDays ? 'good-text' : ''}">${bt.ml.stockoutDays}</div></div>
      <div class="cell"><div class="t">Avg stock value · actual → advisor</div><div class="v">${inr(bt.hist.invValue)} → ${inr(bt.ml.invValue)}</div></div>
    </div>
    <p class="small muted">Replay of ${app.BT.from} → ${app.BT.to}: the advisor's ordering policy is simulated day by day against real demand, starting from the actual stock on day one.</p>` : '<p class="muted">Not enough history for a backtest.</p>';
}

// ------------------------------------------------------------------ backtest
function change(a, b, lowerIsBetter = true) {
  if (!a) return '';
  const d = (b - a) / a;
  const good = lowerIsBetter ? d < 0 : d > 0;
  return `<span class="${good ? 'good-text' : 'bad-text'}">${d > 0 ? '+' : ''}${Math.round(d * 100)}%</span>`;
}

function renderBacktest() {
  const { total: t, rows, from, to } = app.BT;
  $('#bt-sub').textContent = `Replay of ${from} → ${to} (Dussehra, Diwali and the Festive Mega Sale) for ${rows.length} products. Three policies face the same real demand.`;
  $('#bt-kpis').innerHTML = [
    kpi('Stock-out days', `${t.hist.stockoutDays} → ${t.ml.stockoutDays}`, `store's actual policy → advisor · ${change(t.hist.stockoutDays, t.ml.stockoutDays)}`, 'good'),
    kpi('Lost sales (units)', `${fmt(t.hist.lostUnits)} → ${fmt(t.ml.lostUnits)}`, `estimated unmet demand · ${change(t.hist.lostUnits, t.ml.lostUnits)}`, 'good'),
    kpi('Avg inventory value', `${inr(t.hist.invValue)} → ${inr(t.ml.invValue)}`, `capital tied up in stock · ${change(t.hist.invValue, t.ml.invValue)}`, 'accent'),
    kpi('Fill rate', `${(t.hist.fillRate * 100).toFixed(1)}% → ${(t.ml.fillRate * 100).toFixed(1)}%`, 'share of demand served from the shelf', 'good'),
    kpi('Forecast error (WAPE)', `${pct(app.A.wapeML)}`, `moving average: ${pct(app.A.wapeMA)} · ${change(app.A.wapeMA, app.A.wapeML)}`, 'accent'),
  ].join('');

  const pols = ['Actual store policy', 'Moving-average policy', 'Advisor (ML) policy'];
  const keys = ['hist', 'ma', 'ml'];
  chart('bt-policy-chart', {
    type: 'bar',
    data: { labels: ['Stock-out days', 'Lost sales (units ÷ 10)', 'Avg inventory value (₹ ’000)', 'Wasted units'],
      datasets: keys.map((k, i) => ({ label: pols[i], data: [t[k].stockoutDays, Math.round(t[k].lostUnits / 10), Math.round(t[k].invValue / 1000), t[k].wasted],
        backgroundColor: ['#c7cbe0', '#fbbf24', '#4f46e5'][i], borderRadius: 5 })) },
    options: { maintainAspectRatio: false, plugins: { legend: { labels: { boxWidth: 12 } } }, scales: { x: { grid: { display: false } } } },
  });

  const dns = app.A.items[0].histDns;
  const tot = (fn) => dns.map((dn, k) => app.A.items.reduce((s, it) => s + fn(it, dn, k), 0));
  chart('bt-daily-chart', {
    type: 'line',
    data: { labels: dns.map(shortDate), datasets: [
      { label: 'Actual sales', data: tot((it, dn) => it.p.rec[dn - it.p.startDn]?.units || 0), borderColor: '#1d2233', borderWidth: 2, pointRadius: 0 },
      { label: 'ML forecast', data: tot((it, dn, k) => it.hist[k].ml), borderColor: '#4f46e5', borderWidth: 2, pointRadius: 0 },
      { label: 'Moving average', data: tot((it, dn, k) => it.hist[k].ma), borderColor: '#f59e0b', borderWidth: 1.5, borderDash: [5, 4], pointRadius: 0 },
    ] },
    options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { labels: { boxWidth: 12 } } },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 16 } }, y: { beginAtZero: true } } },
  });

  $('#bt-table').innerHTML = `<thead><tr><th>Product</th><th class="num">WAPE · ML</th><th class="num">WAPE · MA</th><th class="num">MAE · ML</th>
    <th class="num">Stock-out days<br>actual / MA / ML</th><th class="num">Lost units<br>actual / ML</th><th class="num">Wasted<br>actual / ML</th><th class="num">Avg stock value<br>actual / ML</th></tr></thead><tbody>` +
    rows.map((r) => `<tr class="click" data-pid="${esc(r.p.id)}"><td><div class="pname">${esc(r.p.name)}</div><div class="pcat">${esc(r.p.category)}</div></td>
      <td class="num ${r.accML.wape <= r.accMA.wape ? 'good-text' : ''}">${pct(r.accML.wape)}</td><td class="num">${pct(r.accMA.wape)}</td><td class="num">${fmt(r.accML.mae, 1)}</td>
      <td class="num">${r.hist.stockoutDays} / ${r.ma.stockoutDays} / <b>${r.ml.stockoutDays}</b></td>
      <td class="num">${fmt(r.hist.lostUnits)} / <b>${fmt(r.ml.lostUnits)}</b></td>
      <td class="num">${fmt(r.hist.wasted)} / <b>${fmt(r.ml.wasted)}</b></td>
      <td class="num">${inr(r.hist.invValue)} / <b>${inr(r.ml.invValue)}</b></td></tr>`).join('') + '</tbody>';

  $('#bt-notes').innerHTML = `<b>How to read this.</b> "Actual store policy" is what really happened, taken from inventory.csv. It includes the manager's manual festive pre-orders. The moving-average and advisor policies are simulated: each day the policy sees only past data, places an order and receives it after the supplier lead time, and perishables expire first-in, first-out. On out-of-stock days the true demand is unknown, so it is estimated as max(actual sales, ML forecast) for all three policies. The model was trained only on data before ${from}.
    <br><br><b>Known weak spot:</b> gift-type products with one huge festival spike (e.g. Dry Fruits Gift Box at Diwali) have only one previous festival to learn from, and that year's sales were themselves capped by a stock-out, so the advisor under-forecasts the peak. Adding more festival history or a manual festive override would fix this.`;
}

// ------------------------------------------------------------------ data tab
function renderData() {
  const r = app.S.report;
  $('#dq-card').innerHTML = `<div class="kv">
    <div>Rows loaded</div><div>${fmt(r.salesRows)} sales · ${fmt(r.inventoryRows)} inventory · ${fmt(r.calendarRows)} calendar</div>
    <div>Products / categories</div><div>${app.S.products.length} / ${app.S.categories.length}</div>
    <div>History</div><div>${E.toISO(Math.min(...app.S.products.map((p) => p.startDn)))} → ${E.toISO(app.S.lastDn)} (calendar to ${E.toISO(app.S.calEnd)})</div>
    <div>Duplicates removed</div><div>${r.duplicates}</div>
    <div>Negative values fixed</div><div>${r.negatives}</div>
    <div>Missing days filled</div><div>${r.missingFilled}</div>
    <div>Censored (out-of-stock) days</div><div>${r.censored} — excluded from training</div>
    <div>Outliers capped</div><div>${r.outliers.length}</div></div>` +
    (r.outliers.length ? `<table style="margin-top:12px"><thead><tr><th>Product</th><th>Date</th><th class="num">Units sold</th><th class="num">Capped to</th></tr></thead><tbody>${r.outliers.map((o) => `<tr><td>${esc(o.product)}</td><td>${o.date}</td><td class="num">${o.units}</td><td class="num">${o.cappedTo}</td></tr>`).join('')}</tbody></table>` : '');
  $('#model-card').innerHTML = `<div class="kv">
    <div>Algorithm</div><div>Random forest regression (ml.js), runs fully in the browser</div>
    <div>Trees / depth</div><div>${E.RF_OPTIONS.nEstimators} trees · max depth ${E.RF_OPTIONS.treeOptions.maxDepth}</div>
    <div>Training rows</div><div>${fmt(app.trainRows)} (sampled; promo, festival and holiday days weighted ×4)</div>
    <div>Training time</div><div>${app.trainMs ? (app.trainMs / 1000).toFixed(1) + ' s' : '—'} (pre-trained for the sample data; uploads retrain in a background worker)</div>
    <div>Train / test split</div><div>by time: before ${E.toISO(app.S.testStart)} / ${E.toISO(app.S.testStart)} → ${E.toISO(app.S.lastDn)}</div>
    <div>Target</div><div>sales ÷ product's normal level (one global model for all products)</div>
    <div>Features (${E.FEATURES.length})</div><div class="small">${E.FEATURES.join(', ')}</div>
    <div>Test accuracy (WAPE)</div><div>${pct(app.A.wapeML)} vs ${pct(app.A.wapeMA)} for the moving average</div></div>`;
}

// ------------------------------------------------------------------ wiring
function renderAll() { renderDashboard(); renderProduct(); renderBacktest(); renderData(); }

function showTab(name) {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  window.scrollTo({ top: 0 });
}
function openProduct(pid) { app.pid = pid; $('#product-select').value = pid; renderProduct(); showTab('product'); }
function setHorizon(h) {
  app.H = h;
  document.querySelectorAll('#horizon-seg button, #horizon-seg-2 button').forEach((b) => b.classList.toggle('active', +b.dataset.h === h));
  renderDashboard(); renderProduct();
}

document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.querySelectorAll('#horizon-seg button, #horizon-seg-2 button').forEach((b) => b.addEventListener('click', () => setHorizon(+b.dataset.h)));
$('#cat-filter').addEventListener('change', (e) => { app.cat = e.target.value; renderDashboard(); });
$('#search').addEventListener('input', (e) => { app.q = e.target.value.trim().toLowerCase(); renderDashboard(); });
$('#product-select').addEventListener('change', (e) => { app.pid = e.target.value; renderProduct(); });
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-pid]');
  if (el && app.A) openProduct(el.dataset.pid);
});
const syncWhatIf = () => {
  const on = $('#whatif-on').checked;
  $('#whatif-disc').disabled = !on;
  $('#whatif-val').textContent = `${$('#whatif-disc').value}% off`;
  app.whatIf = on ? +$('#whatif-disc').value : 0;
  renderProduct();
};
$('#whatif-on').addEventListener('change', syncWhatIf);
$('#whatif-disc').addEventListener('input', syncWhatIf);

$('#btn-upload').addEventListener('click', async () => {
  const files = ['sales', 'inventory', 'calendar'].map((k) => $('#f-' + k).files[0]);
  const msg = $('#upload-msg');
  if (files.some((f) => !f)) { msg.innerHTML = '<span class="err">Please choose all three CSV files.</span>'; return; }
  try {
    const [s, i, c] = await Promise.all(files.map(parseFile));
    await run(s, i, c, true);
    app.raw = { s, i, c };
    msg.innerHTML = '<span class="ok">Loaded, retrained and re-tested on the uploaded data.</span>';
  } catch (err) { overlay(null); msg.innerHTML = `<span class="err">${esc(err.message)}</span>`; }
});
$('#btn-retrain').addEventListener('click', async () => {
  try { await run(app.raw.s, app.raw.i, app.raw.c, true); $('#upload-msg').innerHTML = '<span class="ok">Model retrained.</span>'; }
  catch (err) { overlay(null); $('#upload-msg').innerHTML = `<span class="err">${esc(err.message)}</span>`; }
});

// boot
(async () => {
  try {
    overlay('Loading data…');
    const [s, i, c] = await Promise.all(['sales', 'inventory', 'calendar'].map((f) => fetch(`data/${f}.csv`).then((r) => { if (!r.ok) throw new Error(`Could not load data/${f}.csv`); return r.text(); }).then(parseText)));
    app.raw = { s, i, c };
    await run(s, i, c);
  } catch (err) {
    overlay(null);
    status('Error', false);
    document.querySelector('main').insertAdjacentHTML('afterbegin', `<div class="alert"><div class="icon">!</div><div><b>Could not start:</b> ${esc(err.message)}. Serve this folder over HTTP (e.g. <code>python -m http.server</code>) or upload the CSVs in the Data &amp; model tab.</div></div>`);
  }
})();
