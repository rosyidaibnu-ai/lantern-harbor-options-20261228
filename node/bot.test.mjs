// Unit tests for Lantern Harbor Options pure helpers. Run: node node/bot.test.mjs
import assert from 'node:assert/strict';
import {
  tagFor, floorToStep, trendSignal, bsEstimate, pickContract, clipQty,
  exitReason, nyseOpen, deribitName, FLATTEN_ALL, FLATTEN_US,
} from './bot.mjs';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

check('order tags are mf1.<commit8>.<n>', () => {
  assert.equal(tagFor('ABCDEF12', 7), 'mf1.abcdef12.7');
});

check('quantities floor to the instrument step', () => {
  assert.equal(floorToStep(0.137, 0.01), '0.13');
  assert.equal(floorToStep(1.29, 0.1), '1.2');
  assert.equal(floorToStep(2.9, 1), '2');
  assert.equal(floorToStep(0.004, 0.01), '0');
});

check('trend signal follows a steady climb and a steady slide', () => {
  const up = Array.from({ length: 60 }, (_, i) => 100 * (1.004 ** i));
  const down = Array.from({ length: 60 }, (_, i) => 100 * (0.996 ** i));
  assert.equal(trendSignal(up).direction, 1);
  assert.equal(trendSignal(down).direction, -1);
  assert.ok(trendSignal(up).strength >= 0.5 && trendSignal(up).strength <= 1);
  assert.equal(trendSignal([1, 2, 3]), null);
});

check('Black-Scholes deep-ITM call is mostly intrinsic with high delta', () => {
  const est = bsEstimate(50000, 35000, 32 / 365, 0.55, 'call');
  assert.ok(est.premium > 15000 && est.premium < 16500, `premium ${est.premium}`);
  assert.ok(est.delta > 0.85 && est.delta < 1, `delta ${est.delta}`);
  const put = bsEstimate(50000, 65000, 32 / 365, 0.55, 'put');
  assert.ok(put.premium > 14500 && put.premium < 16000 && put.delta < -0.85);
});

check('contract picker rejects lottery, wide-spread and high-theta rows', () => {
  const rows = [
    { symbol: 'OTM', strike: 60000, type: 'call', premium: 800, delta: 0.25, spreadFrac: 0.02 },
    { symbol: 'WIDE', strike: 35000, type: 'call', premium: 14600, delta: 0.93, spreadFrac: 0.09 },
    { symbol: 'THETA', strike: 44000, type: 'call', premium: 9000, delta: 0.8, spreadFrac: 0.02 },
    { symbol: 'GOOD', strike: 35000, type: 'call', premium: 14610, delta: 0.93, spreadFrac: 0.014 },
    { symbol: 'PUT', strike: 65000, type: 'put', premium: 15200, delta: -0.92, spreadFrac: 0.02 },
  ];
  assert.equal(pickContract(rows, 49274, 1).symbol, 'GOOD');
  assert.equal(pickContract(rows, 49274, -1).symbol, 'PUT');
  assert.equal(pickContract([], 49274, 1), null);
  // A US contract whose premium breaches the 8%-of-equity cap is never picked.
  const us = [
    { symbol: 'TOODEEP', strike: 388, type: 'put', premium: 119, delta: -1, spreadFrac: null, multiplier: 100 },
    { symbol: 'RIGHT', strike: 320, type: 'put', premium: 52, delta: -0.99, spreadFrac: null, multiplier: 100 },
  ];
  assert.equal(pickContract(us, 268, -1, 100000).symbol, 'RIGHT');
});

check('clip sizing respects delta share, premium cap and minimums', () => {
  // BTC sleeve: 13% delta share of $100k at spot 49274, delta .93 -> ~0.28 BTC
  // total, premium cap 8% at $14610 -> 0.54 BTC, so delta binds: clip ~0.09.
  const qty = clipQty({
    equity: 100000, deltaShare: 0.13, strength: 1, spot: 49274,
    premium: 14610, delta: 0.93, multiplier: 1, minQty: 0.01, step: 0.01, clipsLeft: 3,
  });
  assert.equal(qty, '0.09');
  // A faint signal halves the clip.
  const half = clipQty({
    equity: 100000, deltaShare: 0.13, strength: 0.5, spot: 49274,
    premium: 14610, delta: 0.93, multiplier: 1, minQty: 0.01, step: 0.01, clipsLeft: 3,
  });
  assert.equal(half, '0.04');
  // Below the venue minimum -> skip.
  const tiny = clipQty({
    equity: 1000, deltaShare: 0.13, strength: 0.5, spot: 49274,
    premium: 14610, delta: 0.93, multiplier: 1, minQty: 0.01, step: 0.01, clipsLeft: 3,
  });
  assert.equal(tiny, '0');
});

check('exit rules: take-profit, stop-loss, flatten windows', () => {
  const mid = Date.parse('2026-12-30T15:00:00Z');
  assert.equal(exitReason({ avgPremium: 100, markPremium: 125, now: mid, kind: 'deribit' }), 'take-profit');
  assert.equal(exitReason({ avgPremium: 100, markPremium: 84, now: mid, kind: 'deribit' }), 'stop-loss');
  assert.equal(exitReason({ avgPremium: 100, markPremium: 103, now: mid, kind: 'deribit' }), null);
  assert.equal(exitReason({ avgPremium: 100, markPremium: 103, now: FLATTEN_US, kind: 'us' }), 'flatten');
  assert.equal(exitReason({ avgPremium: 100, markPremium: 103, now: FLATTEN_ALL, kind: 'deribit' }), 'flatten');
  assert.equal(exitReason({ avgPremium: 100, markPremium: 103, now: mid, kind: 'us', trendFlip: true }), 'trend-flip');
});

check('NYSE session check honours hours, weekends and the Jan 1 holiday', () => {
  assert.equal(nyseOpen(new Date('2026-12-28T15:00:00Z')), true);  // Mon 10:00 ET
  assert.equal(nyseOpen(new Date('2026-12-28T14:00:00Z')), false); // Mon 09:00 ET
  assert.equal(nyseOpen(new Date('2026-12-28T21:30:00Z')), false); // Mon 16:30 ET
  assert.equal(nyseOpen(new Date('2027-01-01T15:00:00Z')), false); // holiday Friday
  assert.equal(nyseOpen(new Date('2027-01-02T15:00:00Z')), false); // Saturday
  assert.equal(nyseOpen(new Date('2027-01-04T20:00:00Z')), true);  // final Monday
});

check('predicted.gg Deribit symbols map to public Deribit names', () => {
  assert.equal(deribitName('BTC_USDC-29JAN27-35000-C'), 'BTC-29JAN27-35000-C');
  assert.equal(deribitName('ETH_USDC-29JAN27-1200-P'), 'ETH-29JAN27-1200-P');
});

console.log(`\n${passed} tests passed`);
