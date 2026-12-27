import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planTick, isEligible, floorQtyText } from '../src/strategy.mjs';
import { bindNonce, base32Lower } from '../src/bind.mjs';
import { symbolFor } from '../src/prices.mjs';
import { renderAvatarPng } from '../src/avatar.mjs';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-28T12:00:00Z');

function candidate(over = {}) {
  return {
    symbol: 'SOME_MARKET_YES.POLYMARKET', tradable: true, closeOnly: false,
    bid: 0.935, ask: 0.945, mid: 0.94, volume24h: 50000, liquidity: 20000,
    endsAt: NOW + 3 * 86_400_000, eventKey: 'some-event', ...over,
  };
}
function snap(over = {}) {
  return {
    nowMs: NOW, equity: 100000, positions: [], candidates: [candidate()],
    dayPeakEquity: 100000, haltedDay: null, fillsSeen: 0, cooldownUntil: {},
    taggedOrders: 160, ...over,
  };
}

test('buys a liquid favourite at 0.15% of equity', () => {
  const plan = planTick(snap({ taggedOrders: 160 }), cfg);
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].kind, 'buy');
  assert.equal(plan.actions[0].notionalUsd, 150);
});

test('tag repair plans tiny round trips until target tagged orders', () => {
  const many = Array.from({ length: 10 }, (_, i) => candidate({
    symbol: `M${i}_YES.POLYMARKET`, eventKey: `event-${i}`,
    bid: 0.938, ask: 0.942, mid: 0.94,
  }));
  const plan = planTick(snap({ candidates: many, taggedOrders: 0 }), cfg);
  const trips = plan.actions.filter((a) => a.reason === 'tag-repair');
  assert.equal(trips.length, cfg.tagRepair.roundTripsPerTick);
  assert.ok(trips.every((a) => a.notionalUsd === cfg.tagRepair.roundTripUsd));
  const done = planTick(snap({ candidates: many, taggedOrders: 160 }), cfg);
  assert.ok(!done.actions.some((a) => a.reason === 'tag-repair'));
});

test('rejects longshots, wide spreads, thin and soon-ending contracts', () => {
  assert.equal(isEligible(candidate({ mid: 0.5, bid: 0.49, ask: 0.51 }), cfg, NOW), false);
  assert.equal(isEligible(candidate({ bid: 0.9, ask: 0.97, mid: 0.935 }), cfg, NOW), false);
  assert.equal(isEligible(candidate({ volume24h: 10 }), cfg, NOW), false);
  assert.equal(isEligible(candidate({ endsAt: NOW + 3600_000 }), cfg, NOW), false);
  assert.equal(isEligible(candidate({ closeOnly: true }), cfg, NOW), false);
  assert.equal(isEligible(candidate(), cfg, NOW), true);
});

test('total deployment cap and per-event cap bind', () => {
  const many = Array.from({ length: 40 }, (_, i) => candidate({
    symbol: `M${i}_YES.POLYMARKET`, eventKey: `event-${i}`,
  }));
  const plan = planTick(snap({ candidates: many }), cfg);
  const buys = plan.actions.filter((a) => a.kind === 'buy');
  assert.equal(buys.length, cfg.basket.maxBuysPerTick);
  const sameEvent = Array.from({ length: 10 }, (_, i) => candidate({
    symbol: `S${i}_YES.POLYMARKET`, eventKey: 'one-event',
  }));
  const plan2 = planTick(snap({ candidates: sameEvent }), cfg);
  assert.equal(plan2.actions.filter((a) => a.kind === 'buy').length, cfg.basket.maxPerEvent);
});

test('stop-drop and take-profit exits fire', () => {
  const held = [{ symbol: 'SOME_MARKET_YES.POLYMARKET', qty: 400, qtyText: '400', entryMid: 0.94, eventKey: 'some-event' }];
  const dropped = planTick(snap({ positions: held, candidates: [candidate({ bid: 0.8, ask: 0.81, mid: 0.805 })] }), cfg);
  assert.equal(dropped.actions[0].kind, 'sell');
  assert.equal(dropped.actions[0].reason, 'stop-drop');
  const rich = planTick(snap({ positions: held, candidates: [candidate({ bid: 0.994, ask: 0.996, mid: 0.995 })] }), cfg);
  assert.equal(rich.actions[0].reason, 'take-profit');
});

test('daily drawdown flattens and halts; no buys in final 12h', () => {
  const held = [{ symbol: 'SOME_MARKET_YES.POLYMARKET', qty: 400, qtyText: '400', entryMid: 0.94, eventKey: 'some-event' }];
  const plan = planTick(snap({ positions: held, equity: 99600, dayPeakEquity: 100000 }), cfg);
  assert.equal(plan.haltToday, true);
  assert.ok(plan.actions.every((a) => a.kind === 'sell'));
  const late = planTick(snap({ nowMs: Date.parse('2027-01-02T20:00:00Z') }), cfg);
  assert.equal(late.actions.filter((a) => a.kind === 'buy').length, 0);
});

test('final flatten keeps a 0.97+ bid, sells below it', () => {
  const held = [{ symbol: 'SOME_MARKET_YES.POLYMARKET', qty: 400, qtyText: '400', entryMid: 0.94, eventKey: 'some-event' }];
  const late = Date.parse('2027-01-02T23:00:00Z');
  const keep = planTick(snap({ nowMs: late, positions: held, candidates: [candidate({ bid: 0.975, ask: 0.985, mid: 0.98 })] }), cfg);
  assert.equal(keep.actions.length, 0);
  const sell = planTick(snap({ nowMs: late, positions: held, candidates: [candidate({ bid: 0.93, ask: 0.94, mid: 0.935 })] }), cfg);
  assert.equal(sell.actions[0].reason, 'final-flatten');
});

test('fill floor tops up with round trips after day 5 only', () => {
  const day5 = Date.parse('2027-01-01T12:00:00Z');
  const fresh = [candidate({ endsAt: day5 + 3 * 86_400_000 })];
  const plan = planTick(snap({ nowMs: day5, fillsSeen: 10, candidates: fresh }), cfg);
  assert.ok(plan.actions.some((a) => a.kind === 'roundtrip'));
  const early = planTick(snap({ fillsSeen: 0 }), cfg);
  assert.ok(!early.actions.some((a) => a.kind === 'roundtrip'));
  const done = planTick(snap({ nowMs: day5, fillsSeen: 20, candidates: fresh }), cfg);
  assert.ok(!done.actions.some((a) => a.kind === 'roundtrip'));
});

test('bind nonce shape and base32 alphabet', () => {
  const nonce = bindNonce('predicted-predictions-week-01', 'acct-1', 'agt_1');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(bindNonce('s', 'a', 'b'), bindNonce('s', 'a', 'b'));
  assert.match(base32Lower(Buffer.from([0xff, 0xff])), /^[a-z2-7]+$/);
});

test('symbol mapping folds slug and caps length', () => {
  assert.equal(symbolFor('will-it-rain', 'YES', '123'), 'WILL_IT_RAIN_YES.POLYMARKET');
  const long = symbolFor('a'.repeat(120), 'NO', '456');
  assert.ok(long.length <= 64);
  assert.ok(long.endsWith('_NO.POLYMARKET'));
});

test('avatar png is a valid small PNG', () => {
  const png = renderAvatarPng();
  assert.deepEqual([...png.slice(0, 4)], [137, 80, 78, 71]);
  assert.ok(png.length <= 512 * 1024);
});

test('floorQtyText never rounds up', () => {
  assert.equal(floorQtyText(10.999), '10.99');
});
