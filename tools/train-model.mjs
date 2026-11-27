// Pre-trains the random forest on the sample data so the app opens instantly.
// The browser retrains automatically when different CSVs are uploaded.
// Usage (from the project root): node tools/train-model.mjs
import { readFileSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import * as E from '../js/engine.js';

const require = createRequire(import.meta.url);
const ML = require('../vendor/ml.min.js');
const Papa = require('../vendor/papaparse.min.js');
const load = (f) => Papa.parse(readFileSync(new URL(`../data/${f}.csv`, import.meta.url), 'utf8'), { header: true, skipEmptyLines: true }).data;

const sales = load('sales'), inventory = load('inventory'), calendar = load('calendar');
const state = E.prepare(sales, inventory, calendar);
const ts = E.buildTrainingSet(state);
const t0 = Date.now();
const rf = new ML.RandomForestRegression(E.RF_OPTIONS);
rf.train(ts.X, ts.y);
const ms = Date.now() - t0;
writeFileSync(new URL('../model/model.json', import.meta.url), JSON.stringify({ sig: E.dataSignature(sales), json: rf.toJSON(), ms, rows: ts.X.length }));
const A = E.analyze(state, ML.RandomForestRegression.load(rf.toJSON()));
console.log(`Trained on ${ts.X.length} rows in ${(ms / 1000).toFixed(1)}s · test WAPE ${(A.wapeML * 100).toFixed(1)}% (moving average ${(A.wapeMA * 100).toFixed(1)}%)`);
