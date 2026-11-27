// Core engine: cleaning, features, forecasting, replenishment policy, explanation, backtest.
// Pure functions (no DOM) so it runs in the browser and in Node for testing.

const DAY = 864e5;
export const LAG = 14;            // history features end 14 days before the target date
export const FEST_WINDOW = 10;    // days before a festival that count as build-up
export const TEST_DAYS = 56;      // backtest window = last 8 weeks
export const FUTURE_DAYS = 35;

export const toDn = (s) => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY);
export const toISO = (dn) => new Date(dn * DAY).toISOString().slice(0, 10);
const num = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const sum = (a) => a.reduce((s, v) => s + v, 0);

export const REQUIRED = {
  sales: ['date', 'product_id', 'product_name', 'category', 'units_sold', 'regular_price', 'selling_price', 'discount_pct', 'on_promotion', 'promotion_type'],
  inventory: ['date', 'product_id', 'opening_stock', 'quantity_received', 'quantity_wasted', 'closing_stock', 'on_order_qty', 'lead_time_days', 'shelf_life_days', 'unit_cost'],
  calendar: ['date', 'is_weekend', 'is_holiday', 'holiday_name', 'festival_name', 'festival_phase', 'promo_event', 'promo_categories', 'promo_discount_pct', 'is_salary_days', 'other_event'],
};

export const FEATURES = ['dow', 'is_weekend', 'month', 'is_holiday', 'is_salary_days', 'days_to_festival',
  'is_festival_day', 'day_after_festival', 'rain_alert', 'cricket_event', 'on_promo', 'discount_pct',
  'is_bogo', 'store_event', 'category', 'shelf_life', 'level28', 'trend_7_28', 'cv28', 'dow_ratio',
  'fest_uplift_prev', 'seasonal_prev'];
const F = Object.fromEntries(FEATURES.map((f, i) => [f, i]));

function validate(name, rows) {
  if (!rows.length) throw new Error(`${name}.csv has no rows`);
  const cols = Object.keys(rows[0]);
  const missing = REQUIRED[name].filter((c) => !cols.includes(c));
  if (missing.length) throw new Error(`${name}.csv is missing column(s): ${missing.join(', ')}`);
}

// ---------------------------------------------------------------- preprocessing
export function prepare(salesRows, invRows, calRows) {
  validate('sales', salesRows); validate('inventory', invRows); validate('calendar', calRows);
  const report = { salesRows: salesRows.length, inventoryRows: invRows.length, calendarRows: calRows.length,
    duplicates: 0, negatives: 0, missingFilled: 0, censored: 0, outliers: [] };

  // Calendar
  const cal = new Map();
  for (const r of calRows) {
    const dn = toDn(r.date);
    if (cal.has(dn)) { report.duplicates++; continue; }
    const dt = new Date(dn * DAY);
    cal.set(dn, {
      dn, date: r.date, dow: (dt.getUTCDay() + 6) % 7, month: dt.getUTCMonth() + 1,
      weekend: num(r.is_weekend) === 1, holiday: num(r.is_holiday) === 1, holidayName: r.holiday_name || '',
      festName: r.festival_name || '', festPhase: r.festival_phase || '', promoEvent: r.promo_event || '',
      promoCats: new Set((r.promo_categories || '').split(';').map((s) => s.trim()).filter(Boolean)),
      promoDisc: num(r.promo_discount_pct), salary: num(r.is_salary_days) === 1, other: r.other_event || '',
    });
  }
  const calDns = [...cal.keys()].sort((a, b) => a - b);
  const festDays = calDns.filter((dn) => cal.get(dn).festPhase === 'Festival Day').map((dn) => ({ dn, name: cal.get(dn).festName }));
  for (const dn of calDns) {
    const c = cal.get(dn);
    const next = festDays.find((f) => f.dn >= dn && f.dn - dn <= FEST_WINDOW);
    c.daysToFest = next ? next.dn - dn : 30; c.nextFest = next?.name || ''; c.festDn = next?.dn ?? null;
    const prev = festDays.find((f) => f.dn === dn - 1);
    c.dayAfter = !!prev; c.prevFest = prev?.name || ''; c.prevFestDn = prev?.dn ?? null;
    c.rain = /rain/i.test(c.other); c.cricket = /cricket|match/i.test(c.other);
  }

  // Sales + inventory, de-duplicated and type-coerced
  const byP = new Map();
  const getP = (r) => {
    if (!byP.has(r.product_id)) byP.set(r.product_id, { id: r.product_id, name: r.product_name || r.product_id, category: r.category || 'Other', sales: new Map(), inv: new Map() });
    return byP.get(r.product_id);
  };
  let lastDn = -Infinity;
  for (const r of salesRows) {
    const p = getP(r); const dn = toDn(r.date);
    if (p.sales.has(dn)) { report.duplicates++; continue; }
    let units = num(r.units_sold);
    if (units < 0) { units = 0; report.negatives++; }
    const disc = num(r.discount_pct);
    p.sales.set(dn, { units, reg: num(r.regular_price), price: num(r.selling_price) || num(r.regular_price), disc,
      promo: num(r.on_promotion) === 1 || disc > 0, ptype: r.promotion_type || '' });
    lastDn = Math.max(lastDn, dn);
  }
  for (const r of invRows) {
    const p = getP(r); const dn = toDn(r.date);
    if (p.inv.has(dn)) { report.duplicates++; continue; }
    const v = {};
    for (const k of ['opening_stock', 'quantity_received', 'quantity_wasted', 'closing_stock', 'on_order_qty', 'lead_time_days', 'shelf_life_days', 'unit_cost', 'reorder_level']) {
      v[k] = num(r[k]);
      if (v[k] < 0) { v[k] = 0; report.negatives++; }
    }
    p.inv.set(dn, v);
  }

  const testStart = lastDn - TEST_DAYS + 1;
  const categories = [...new Set([...byP.values()].map((p) => p.category))].sort();
  const products = [];
  for (const raw of byP.values()) {
    const dns = [...raw.sales.keys(), ...raw.inv.keys()];
    const startDn = Math.min(...dns);
    const rec = [];
    let prevReg = 0, prevClose = 0, last = null;
    for (let dn = startDn; dn <= lastDn; dn++) {
      let s = raw.sales.get(dn);
      if (!s) { report.missingFilled++; s = { units: 0, reg: prevReg, price: prevReg, disc: 0, promo: false, ptype: '' }; }
      const iv = raw.inv.get(dn);
      const closing = iv ? iv.closing_stock : Math.max(0, prevClose - s.units);
      const r = { dn, units: s.units, unitsClean: s.units, reg: s.reg, price: s.price, disc: s.disc, promo: s.promo,
        bogo: /buy 1|bogo/i.test(s.ptype), storeEvent: /store/i.test(s.ptype), ptype: s.ptype,
        opening: iv ? iv.opening_stock : prevClose, received: iv ? iv.quantity_received : 0, wasted: iv ? iv.quantity_wasted : 0,
        closing, onOrder: iv ? iv.on_order_qty : 0, stockout: !!iv && closing <= 0 };
      if (r.stockout) report.censored++;
      if (iv) last = iv;
      prevReg = s.reg || prevReg; prevClose = closing;
      rec.push(r);
    }
    const lastRec = rec[rec.length - 1];
    products.push({ id: raw.id, name: raw.name, category: raw.category, cat: categories.indexOf(raw.category), startDn, rec,
      lead: last?.lead_time_days || 2, shelf: last?.shelf_life_days || 30, unitCost: last?.unit_cost || 0.75 * prevReg,
      price: prevReg, onHand: lastRec.closing, onOrder: lastRec.onOrder, reorderLevel: last?.reorder_level || 0 });
  }
  products.sort((a, b) => a.id.localeCompare(b.id));

  // Outliers: unexplained spikes far above the local level are capped
  for (const p of products) {
    const n = p.rec.length, ratios = [];
    for (let i = 0; i < n; i++) {
      let s = 0, k = 0;
      for (let j = Math.max(0, i - 14); j <= Math.min(n - 1, i + 14); j++) if (j !== i && !p.rec[j].stockout) { s += p.rec[j].units; k++; }
      p.rec[i].local = k ? s / k : 0;
      if (p.rec[i].local > 0) ratios.push(p.rec[i].units / p.rec[i].local);
    }
    ratios.sort((a, b) => a - b);
    const q = (f) => ratios[Math.floor(f * (ratios.length - 1))] || 0;
    const thresh = q(0.75) + 3 * (q(0.75) - q(0.25));
    for (const r of p.rec) {
      const c = cal.get(r.dn);
      const explained = r.promo || !c || c.festName || c.holiday || c.other || c.promoEvent || c.daysToFest <= FEST_WINDOW || c.dayAfter;
      if (!explained && r.units >= 10 && r.local > 0 && r.units / r.local > thresh && Math.round(thresh * r.local) < r.units) {
        r.unitsClean = Math.round(thresh * r.local);
        report.outliers.push({ product: p.name, date: toISO(r.dn), units: r.units, cappedTo: r.unitsClean });
      }
    }
    // Prefix sums for fast rolling levels. "norm" = normal days only (no promo/festival/holiday/event,
    // not censored) -> baseline level the model scales. "all" = every non-censored day (moving-average baseline).
    p.norm = { S: [0], C: [0], Q: [0] }; p.all = { S: [0], C: [0], Q: [0] };
    for (const r of p.rec) {
      const c = cal.get(r.dn);
      const special = r.promo || !c || c.festName || c.holiday || c.other || c.promoEvent || c.daysToFest <= FEST_WINDOW || c.dayAfter;
      for (const [t, ok] of [[p.norm, !r.stockout && !special], [p.all, !r.stockout]]) {
        t.S.push(t.S.at(-1) + (ok ? r.unitsClean : 0)); t.C.push(t.C.at(-1) + (ok ? 1 : 0)); t.Q.push(t.Q.at(-1) + (ok ? r.unitsClean ** 2 : 0));
      }
    }
    // Weekday profile from training period
    const ds = Array(7).fill(0), dc = Array(7).fill(0);
    for (const r of p.rec) if (r.dn < testStart && !r.stockout) { const c = cal.get(r.dn); if (c) { ds[c.dow] += r.unitsClean; dc[c.dow]++; } }
    const means = ds.map((s, i) => (dc[i] ? s / dc[i] : 0));
    const avg = sum(means) / 7 || 1;
    p.dowRatio = means.map((m) => (m ? m / avg : 1));
  }

  return { cal, calEnd: calDns.at(-1), festDays, products, categories, lastDn, testStart, report };
}

// ---------------------------------------------------------------- features
function levelWin(p, end, len, t = p.all) {
  const e = Math.min(end, p.rec.length - 1);
  if (e < 0) return null;
  const s = Math.max(0, e - len + 1);
  const c = t.C[e + 1] - t.C[s];
  if (c < Math.min(3, len)) return null;
  const m = (t.S[e + 1] - t.S[s]) / c;
  return { mean: m, sd: Math.sqrt(Math.max(0, (t.Q[e + 1] - t.Q[s]) / c - m * m)) };
}
const baseLevel = (p, end, len) => levelWin(p, end, len, p.norm) || levelWin(p, end, len * 2, p.norm) || levelWin(p, end, len);

function prevRatio(p, dn, half) {
  const j = dn - p.startDn;
  if (j < 42 || j >= p.rec.length) return -1;
  let s = 0, k = 0;
  for (let q = Math.max(0, j - half); q <= Math.min(p.rec.length - 1, j + half); q++) { s += p.rec[q].unitsClean; k++; }
  const L = baseLevel(p, j - LAG, 28);
  return L && k ? s / k / Math.max(L.mean, 0.3) : -1;
}

function festUpliftPrev(state, p, c) {
  let name, fd, offset;
  if (c.daysToFest <= FEST_WINDOW) { name = c.nextFest; fd = c.festDn; offset = -c.daysToFest; }
  else if (c.dayAfter) { name = c.prevFest; fd = c.prevFestDn; offset = 1; }
  else return 1;
  const prev = state.festDays.filter((f) => f.name === name && f.dn < fd - 200).at(-1);
  return prev ? prevRatio(p, prev.dn + offset, 0) : -1;
}

/** Feature row for product p on day dn. ov = { promoDisc } what-if override for future days. */
export function featureRow(state, p, dn, ov) {
  const c = state.cal.get(dn);
  if (!c) return null;
  const i = dn - p.startDn;
  const L28 = baseLevel(p, i - LAG, 28);
  if (!L28) return null;
  const L7 = levelWin(p, i - LAG, 7, p.norm) || L28;
  const ma = levelWin(p, i - LAG, 28) || L28;
  const level = Math.max(L28.mean, 0.3);
  const r = i < p.rec.length ? p.rec[i] : null;
  let promo, disc, bogo, storeEv;
  if (r) { promo = r.promo; disc = r.disc; bogo = r.bogo; storeEv = r.storeEvent; }
  else {
    const ev = c.promoCats.has(p.category) ? c.promoDisc : 0;
    promo = ev > 0; disc = ev; bogo = false; storeEv = ev > 0;
    if (ov && ov.promoDisc > 0) { promo = true; disc = Math.max(disc, ov.promoDisc); }
  }
  const x = [c.dow, +c.weekend, c.month, +c.holiday, +c.salary, c.daysToFest, +(c.daysToFest === 0), +c.dayAfter,
    +c.rain, +c.cricket, +promo, disc, +bogo, +storeEv, p.cat, p.shelf, L28.mean, L7.mean / level, L28.sd / level,
    p.dowRatio[c.dow], festUpliftPrev(state, p, c), prevRatio(p, dn - 364, 3)];
  return { x, level, ma: ma.mean, rec: r, cal: c };
}

// ---------------------------------------------------------------- training set
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function buildTrainingSet(state, size = 1500, seed = 7) {
  const cand = [];
  for (const p of state.products) {
    for (let i = 42; i < p.rec.length; i++) {
      const r = p.rec[i];
      if (r.dn >= state.testStart || r.stockout) continue;      // time split + censored demand excluded
      const f = featureRow(state, p, r.dn);
      if (!f) continue;
      const c = f.cal;
      const special = r.promo || c.holiday || c.other || c.daysToFest <= FEST_WINDOW || c.dayAfter;
      cand.push({ x: f.x, y: Math.min(40, r.unitsClean / f.level), w: special ? 4 : 1 });
    }
  }
  const rand = rng(seed);
  cand.forEach((c) => { c.key = Math.pow(rand(), 1 / c.w); });        // weighted sampling w/o replacement
  cand.sort((a, b) => b.key - a.key);
  const pick = cand.slice(0, size);
  return { X: pick.map((c) => c.x), y: pick.map((c) => c.y), available: cand.length };
}

/** Cheap fingerprint of the input data + model settings (used to reuse a pre-trained / cached model). */
export function dataSignature(salesRows) {
  let h = 5381;
  const s = salesRows.length + '|' + salesRows.at(-1)?.date + '|' + salesRows.reduce((a, r) => a + (+r.units_sold || 0), 0) + '|' + JSON.stringify(RF_OPTIONS);
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h);
}

export const RF_OPTIONS = { seed: 42, nEstimators: 20, maxFeatures: 0.6, replacement: true, useSampleBagging: true,
  noOOB: true, treeOptions: { maxDepth: 8, minNumSamples: 5 } };

// ---------------------------------------------------------------- forecasting
function predictRange(state, model, p, dns, ov) {
  const rows = dns.map((dn) => featureRow(state, p, dn, ov));
  const ok = rows.filter(Boolean);
  const yhat = ok.length ? model.predict(ok.map((r) => r.x)) : [];
  let k = 0;
  return rows.map((r) => (r ? { ml: Math.max(0, yhat[k++] * r.level), ma: r.ma * r.x[F.dow_ratio], row: r } : { ml: 0, ma: 0, row: null }));
}

function accuracy(actual, pred) {
  const ae = actual.map((a, i) => Math.abs(a - pred[i]));
  const sa = sum(actual) || 1;
  const rmse = Math.sqrt(sum(actual.map((a, i) => (a - pred[i]) ** 2)) / (actual.length || 1));
  return { mae: sum(ae) / (actual.length || 1), wape: sum(ae) / sa, bias: (sum(pred) - sum(actual)) / sa,
    sigRel: Math.max(0.1, rmse / (sa / (actual.length || 1))) };
}

/** Runs the model over the backtest window and the future horizon for every product. */
export function analyze(state, model) {
  const { testStart, lastDn } = state;
  const futEnd = Math.min(state.calEnd, lastDn + FUTURE_DAYS);
  const out = [];
  for (const p of state.products) {
    const hist = [], fut = [];
    for (let dn = testStart; dn <= lastDn; dn++) hist.push(dn);
    for (let dn = lastDn + 1; dn <= futEnd; dn++) fut.push(dn);
    const H = predictRange(state, model, p, hist);
    const Fu = predictRange(state, model, p, fut);
    const idx = hist.map((dn) => dn - p.startDn);
    const valid = idx.map((i, k) => (i >= 0 && !p.rec[i].stockout && H[k].row ? k : -1)).filter((k) => k >= 0);
    const act = valid.map((k) => p.rec[idx[k]].units);
    const accML = accuracy(act, valid.map((k) => H[k].ml));
    const accMA = accuracy(act, valid.map((k) => H[k].ma));
    out.push({ p, histDns: hist, hist: H, futDns: fut, fut: Fu, accML, accMA });
  }
  const tot = (key) => {
    let ae = 0, a = 0;
    for (const o of out) {
      o.histDns.forEach((dn, k) => {
        const r = o.p.rec[dn - o.p.startDn];
        if (r && !r.stockout && o.hist[k].row) { ae += Math.abs(r.units - o.hist[k][key]); a += r.units; }
      });
    }
    return ae / (a || 1);
  };
  return { items: out, wapeML: tot('ml'), wapeMA: tot('ma'), futEnd };
}

export function forecastFuture(state, model, item, ov) {
  return ov && ov.promoDisc > 0 ? predictRange(state, model, item.p, item.futDns, ov) : item.fut;
}

// ---------------------------------------------------------------- policy
const phi = (z) => Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI);
export function Phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = phi(z) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return z >= 0 ? 1 - d : d; }

function demandStats(preds, sigRel, days) {
  const xs = preds.slice(0, Math.max(1, days));
  const mu = sum(xs);
  const sigma = Math.sqrt(sum(xs.map((m) => Math.max((sigRel * m) ** 2, m)))) || 0.5;
  return { mu, sigma };
}
const riskOf = (stock, s) => 1 - Phi((stock - s.mu) / s.sigma);
const shortfall = (stock, s) => { const z = (stock - s.mu) / s.sigma; return s.sigma * (phi(z) - z * (1 - Phi(z))); };

/** Replenishment recommendation. preds = daily mean forecasts starting tomorrow. */
export function recommend(p, preds, sigRel, H, onHand = p.onHand, onOrder = p.onOrder) {
  const perishable = p.shelf <= 30;
  const R = p.shelf <= 7 ? 1 : 3;                     // review period
  const L = Math.max(1, p.lead), P = L + R;
  const z = perishable ? 1.28 : 1.65;                  // 90% / 95% service level
  const position = onHand + onOrder;
  const sL = demandStats(preds, sigRel, L), sP = demandStats(preds, sigRel, P), sH = demandStats(preds, sigRel, H);
  const reorderPoint = Math.ceil(sL.mu + z * sL.sigma);
  const orderUpTo = Math.ceil(sP.mu + z * sP.sigma);
  let order = Math.max(0, orderUpTo - position);
  let cappedByShelf = false;
  if (perishable && order > 0) {
    const cap = Math.max(0, Math.floor(demandStats(preds, 0, L + p.shelf).mu - position));
    if (cap < order) { order = cap; cappedByShelf = true; }
  }
  const avg14 = sum(preds.slice(0, 14)) / Math.min(14, preds.length) || 0.01;
  const daysCover = onHand / avg14;
  let excessUnits = 0, wasteUnits = 0;
  if (perishable) wasteUnits = Math.max(0, Math.round(onHand - demandStats(preds, 0, p.shelf).mu));
  const T = Math.max(14, 2 * P);                     // days of cover beyond which stock is excess
  if (!perishable || p.shelf > T) excessUnits = daysCover > T ? Math.max(0, Math.round(onHand - avg14 * T)) : 0;
  const surplus = Math.max(excessUnits, wasteUnits >= Math.max(2, 0.1 * onHand) ? wasteUnits : 0);
  // Risk = chance demand before the next delivery cycle (lead time + review period) exceeds stock + on-order
  const riskH = riskOf(position, sP);
  const riskL = riskOf(position, sL);
  const riskAfter = riskOf(position + order, sP);
  const lostUnits = shortfall(position, sP);
  return { H, L, R, P, z, position, reorderPoint, orderUpTo, order, cappedByShelf, muH: sH.mu, sigmaH: sH.sigma,
    lowH: Math.max(0, sH.mu - 1.2816 * sH.sigma), highH: sH.mu + 1.2816 * sH.sigma,
    riskH, riskL, riskAfter, daysCover, lostUnits, revenueAtRisk: lostUnits * p.price,
    excessUnits: surplus, excessValue: surplus * p.unitCost, isWaste: perishable && surplus > 0 && surplus === wasteUnits,
    orderValue: order * p.unitCost,
    level: riskH >= 0.5 ? 'High' : riskH >= 0.2 ? 'Medium' : 'Low' };
}

// ---------------------------------------------------------------- explanation
const DRIVERS = [
  { key: 'Promotion', active: (x) => x[F.on_promo] > 0, apply: (x) => { x[F.on_promo] = 0; x[F.discount_pct] = 0; x[F.is_bogo] = 0; x[F.store_event] = 0; } },
  { key: 'Festival', active: (x) => x[F.days_to_festival] <= FEST_WINDOW || x[F.day_after_festival] > 0, apply: (x) => { x[F.days_to_festival] = 30; x[F.is_festival_day] = 0; x[F.day_after_festival] = 0; x[F.fest_uplift_prev] = 1; } },
  { key: 'Weekend', active: (x) => x[F.is_weekend] > 0, apply: (x, p) => { x[F.dow] = 2; x[F.is_weekend] = 0; x[F.dow_ratio] = p.dowRatio[2]; } },
  { key: 'Public holiday', active: (x) => x[F.is_holiday] > 0, apply: (x) => { x[F.is_holiday] = 0; } },
  { key: 'Salary days', active: (x) => x[F.is_salary_days] > 0, apply: (x) => { x[F.is_salary_days] = 0; } },
  { key: 'Weather / events', active: (x) => x[F.rain_alert] + x[F.cricket_event] > 0, apply: (x) => { x[F.rain_alert] = 0; x[F.cricket_event] = 0; } },
  { key: 'Seasonality', active: (x) => x[F.seasonal_prev] > 0 && Math.abs(x[F.seasonal_prev] - 1) > 0.1, apply: (x) => { x[F.seasonal_prev] = 1; } },
  { key: 'Recent trend', active: (x) => Math.abs(x[F.trend_7_28] - 1) > 0.08, apply: (x) => { x[F.trend_7_28] = 1; } },
];

export function explain(model, p, preds, H) {
  const rows = preds.slice(0, H).filter((r) => r.row);
  const total = sum(rows.map((r) => r.ml));
  const drivers = [];
  for (const d of DRIVERS) {
    const act = rows.filter((r) => d.active(r.row.x));
    if (!act.length) continue;
    const X = act.map((r) => { const x = r.row.x.slice(); d.apply(x, p); return x; });
    const y = model.predict(X);
    const without = sum(y.map((v, k) => Math.max(0, v * act[k].row.level)));
    const delta = sum(act.map((r) => r.ml)) - without;
    if (Math.abs(delta) >= Math.max(1, 0.03 * total)) drivers.push({ key: d.key, delta, days: act.length });
  }
  drivers.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const level = rows.length ? rows[0].row.level : 0;
  const events = [...new Set(rows.flatMap((r) => [r.row.cal.nextFest, r.row.cal.promoEvent, r.row.cal.holidayName, r.row.cal.other]).filter(Boolean))];
  return { total, level, drivers, events };
}

export function explanationText(p, rec, ex, H) {
  const f = (v) => Math.round(v).toLocaleString('en-IN');
  const parts = [];
  parts.push(`Recent normal demand for ${p.name} is about ${ex.level.toFixed(1)} units/day. Over the next ${H} days the model expects ${f(rec.muH)} units (likely range ${f(rec.lowH)}–${f(rec.highH)}).`);
  if (ex.events.length) parts.push(`Upcoming calendar events in this window: ${ex.events.join(', ')}.`);
  if (ex.drivers.length) parts.push('Main drivers: ' + ex.drivers.slice(0, 4).map((d) => `${d.key} ${d.delta >= 0 ? 'adds' : 'removes'} ~${f(Math.abs(d.delta))} units`).join('; ') + '.');
  parts.push(`Stock on hand is ${f(p.onHand)}${p.onOrder ? ` with ${f(p.onOrder)} on order` : ''}, about ${rec.daysCover.toFixed(1)} days of cover; supplier lead time is ${rec.L} day(s).`);
  if (rec.order > 0) parts.push(`To cover the next ${rec.P} days (lead time + review period) at a ${rec.z > 1.5 ? 95 : 90}% service level the shelf needs ${f(rec.orderUpTo)} units, so order ${f(rec.order)}${rec.cappedByShelf ? ' (capped so it can sell within its shelf life)' : ''}. This cuts stock-out risk from ${Math.round(rec.riskH * 100)}% to ${Math.round(rec.riskAfter * 100)}%.`);
  else parts.push(`No order needed now: stock + on-order already covers the next ${rec.P} days (target ${f(rec.orderUpTo)}). Stock-out risk is ${Math.round(rec.riskH * 100)}%.`);
  if (rec.excessUnits > 0) parts.push(rec.isWaste ? `About ${f(rec.excessUnits)} units may expire before they sell — consider a markdown.` : `About ${f(rec.excessUnits)} units (₹${f(rec.excessValue)} at cost) are surplus to expected demand — pause orders or run a promotion.`);
  return parts.join(' ');
}

// ---------------------------------------------------------------- backtest replay
function replay(state, item, key, sigRel) {
  const { p } = item;
  const dns = item.histDns;
  const all = [...item.hist, ...item.fut].map((r) => r[key]);
  const mlAll = item.hist.map((r) => r.ml);
  const i0 = dns[0] - p.startDn;
  if (i0 < 1) return null;
  const start = p.rec[i0];
  let batches = [{ q: start.opening, exp: dns[0] + p.shelf }];
  const arrivals = new Map();
  if (p.rec[i0 - 1].onOrder > 0) arrivals.set(dns[0] - 1 + p.lead, p.rec[i0 - 1].onOrder);
  let onOrder = p.rec[i0 - 1].onOrder;
  const m = { stockoutDays: 0, lostUnits: 0, lostRevenue: 0, wasted: 0, sold: 0, demand: 0, invValue: 0, orders: 0 };
  dns.forEach((dn, k) => {
    const r = p.rec[dn - p.startDn];
    const got = arrivals.get(dn) || 0;
    if (got) { batches.push({ q: got, exp: dn + p.shelf }); onOrder -= got; }
    const demand = r.stockout ? Math.max(r.units, Math.round(mlAll[k])) : r.units;
    let need = demand, sold = 0;
    for (const b of batches) { const t = Math.min(need, b.q); b.q -= t; need -= t; sold += t; if (!need) break; }
    if (p.shelf <= 30) for (const b of batches) if (b.exp <= dn && b.q > 0) { m.wasted += b.q; b.q = 0; }
    batches = batches.filter((b) => b.q > 0);
    const closing = sum(batches.map((b) => b.q));
    m.sold += sold; m.demand += demand; m.lostUnits += demand - sold; m.lostRevenue += (demand - sold) * r.price;
    if (closing === 0) m.stockoutDays++;
    m.invValue += closing * p.unitCost;
    const rec = recommend(p, all.slice(k + 1), sigRel, 7, closing, onOrder);
    if (rec.order > 0) { arrivals.set(dn + p.lead, (arrivals.get(dn + p.lead) || 0) + rec.order); onOrder += rec.order; m.orders++; }
  });
  m.invValue /= dns.length;
  return m;
}

function historical(item) {
  const { p } = item;
  const m = { stockoutDays: 0, lostUnits: 0, lostRevenue: 0, wasted: 0, sold: 0, demand: 0, invValue: 0, orders: 0 };
  item.histDns.forEach((dn, k) => {
    const r = p.rec[dn - p.startDn];
    const demand = r.stockout ? Math.max(r.units, Math.round(item.hist[k].ml)) : r.units;
    m.sold += r.units; m.demand += demand; m.lostUnits += demand - r.units; m.lostRevenue += (demand - r.units) * r.price;
    m.wasted += r.wasted; if (r.closing <= 0) m.stockoutDays++; m.invValue += r.closing * p.unitCost;
    if (r.received > 0) m.orders++;
  });
  m.invValue /= item.histDns.length;
  return m;
}

export function backtest(state, analysis) {
  const rows = [];
  const total = { hist: {}, ma: {}, ml: {} };
  for (const item of analysis.items) {
    const hist = historical(item);
    const ml = replay(state, item, 'ml', item.accML.sigRel);
    const ma = replay(state, item, 'ma', item.accMA.sigRel);
    if (!ml || !ma) continue;
    rows.push({ p: item.p, hist, ma, ml, accML: item.accML, accMA: item.accMA });
    for (const [k, m] of [['hist', hist], ['ma', ma], ['ml', ml]]) for (const f in m) total[k][f] = (total[k][f] || 0) + m[f];
  }
  for (const k in total) total[k].fillRate = total[k].sold / (total[k].demand || 1);
  return { rows, total, from: toISO(state.testStart), to: toISO(state.lastDn) };
}
