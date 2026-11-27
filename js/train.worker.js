// Trains the random forest off the main thread so the UI stays responsive.
importScripts('../vendor/ml.min.js');

self.onmessage = (e) => {
  const { X, y, options } = e.data;
  try {
    const t0 = performance.now();
    const rf = new ML.RandomForestRegression(options);
    rf.train(X, y);
    self.postMessage({ json: rf.toJSON(), ms: Math.round(performance.now() - t0) });
  } catch (err) {
    self.postMessage({ error: String(err && err.message || err) });
  }
};
