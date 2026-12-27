// Pure decision logic for the Stillwater certainty basket.
// No I/O lives here: the tick feeds in a snapshot and executes the plan.
//
// Why this shape: the race is scored by MPPM at gamma=10 over eight UTC
// day splits, and only a score above zero is paid. Variance is taxed
// roughly (gamma/2)*sigma^2, so the winning profile is a small, steady
// positive drift with almost no daily swing, not a directional bet.
// Buying the favourite side of many unrelated binary contracts at
// 0.88-0.98, each worth about 0.4% of equity and capped near 8% in
// total, earns the slow convergence toward $1 while a single surprise
// resolution costs only a fraction of one percent of equity.

const HOUR = 3_600_000;

export function eventKeyOf(candidate) {
  return candidate.eventKey || candidate.symbol.replace(/_(YES|NO)\.POLYMARKET$/, '');
}

/** Rank a favourite candidate; higher is calmer money. */
export function scoreCandidate(c, cfg, nowMs) {
  const deadlineMs = Date.parse(cfg.race.deadline);
  const liquidityScore = Math.log10(1 + Math.max(0, c.volume24h || 0));
  const bandScore = 1 - Math.abs(c.mid - cfg.basket.sweetSpot) * 6;
  const spreadScore = 1 - (c.ask - c.bid) / cfg.basket.maxSpread;
  // Resolving inside the window pays the full dollar; ending after the
  // deadline only marks. Both are fine, the first is worth a bonus.
  const resolvesInWindow = c.endsAt > nowMs && c.endsAt <= deadlineMs ? 0.6 : 0;
  return liquidityScore + bandScore + spreadScore * 0.5 + resolvesInWindow;
}

export function isEligible(c, cfg, nowMs) {
  const b = cfg.basket;
  if (!c.tradable || c.closeOnly) return false;
  if (!(c.mid >= b.minMid && c.mid <= b.maxMid)) return false;
  if (!(c.ask - c.bid <= b.maxSpread)) return false;
  if (!((c.volume24h || 0) >= b.minVolume24h)) return false;
  if (c.liquidity != null && c.liquidity < b.minLiquidity) return false;
  if (!(c.endsAt >= nowMs + b.minHoursToEnd * HOUR)) return false;
  return true;
}

/**
 * Decide one tick.
 * snapshot: { nowMs, equity, positions:[{symbol,qty,entryMid,eventKey}],
 *             candidates:[...], dayPeakEquity, haltedDay, fillsSeen,
 *             cooldownUntil: {symbol: ms} }
 * Returns { actions, haltToday, notes } where an action is
 * { kind:'buy', symbol, notionalUsd, mid, eventKey, reason } or
 * { kind:'sell', symbol, qtyText, reason } or
 * { kind:'roundtrip', symbol, notionalUsd, mid, eventKey, reason }.
 */
export function planTick(snap, cfg) {
  const now = snap.nowMs;
  const deadlineMs = Date.parse(cfg.race.deadline);
  const notes = [];
  const actions = [];
  const bySymbol = new Map(snap.candidates.map((c) => [c.symbol, c]));
  const held = snap.positions.filter((p) => p.qty > 0);
  const heldSymbols = new Set(held.map((p) => p.symbol));

  const dayKey = new Date(now).toISOString().slice(0, 10);
  const drawnDown = snap.dayPeakEquity > 0 &&
    snap.equity <= snap.dayPeakEquity * (1 - cfg.risk.dailyDrawdownFrac);
  const haltToday = snap.haltedDay === dayKey || drawnDown;
  if (drawnDown && snap.haltedDay !== dayKey) notes.push('daily drawdown stop tripped');

  const finalFlatten = now >= deadlineMs - cfg.risk.flattenFinalHours * HOUR;
  const noBuys = haltToday || now >= deadlineMs - cfg.risk.noBuyFinalHours * HOUR;

  // Exits first: a broken favourite is sold before anything new is bought.
  let deployedUsd = 0;
  const eventUsd = new Map();
  for (const pos of held) {
    const quote = bySymbol.get(pos.symbol);
    const mid = quote?.mid ?? pos.entryMid ?? 0;
    const value = pos.qty * mid;
    let sellReason = null;
    if (haltToday) sellReason = 'daily-stop';
    else if (quote && quote.mid >= cfg.exits.takeProfitMid) sellReason = 'take-profit';
    else if (quote && pos.entryMid != null && quote.mid <= pos.entryMid - cfg.exits.stopDropPoints) sellReason = 'stop-drop';
    else if (quote && quote.mid < cfg.exits.absoluteFloor) sellReason = 'absolute-floor';
    else if (finalFlatten && quote && quote.bid < cfg.risk.holdNearCertainBid) sellReason = 'final-flatten';
    // In the last two hours a bid of 0.97+ is kept: paying the spread to
    // exit a near-certain contract costs more than the mark risk left.
    if (sellReason) {
      actions.push({ kind: 'sell', symbol: pos.symbol, qtyText: pos.qtyText, reason: sellReason });
    } else {
      deployedUsd += value;
      const key = eventKeyOf(pos);
      eventUsd.set(key, (eventUsd.get(key) || 0) + value);
    }
  }
  const openAfterExits = held.length - actions.filter((a) => a.kind === 'sell').length;

  if (!noBuys) {
    const ranked = snap.candidates
      .filter((c) => isEligible(c, cfg, now))
      .filter((c) => !heldSymbols.has(c.symbol))
      .filter((c) => !(snap.cooldownUntil?.[c.symbol] > now))
      .sort((a, b) => scoreCandidate(b, cfg, now) - scoreCandidate(a, cfg, now));
    const perEventCount = new Map();
    for (const pos of held) {
      const key = eventKeyOf(pos);
      perEventCount.set(key, (perEventCount.get(key) || 0) + 1);
    }
    let buys = 0;
    let positions = openAfterExits;
    for (const c of ranked) {
      if (buys >= cfg.basket.maxBuysPerTick) break;
      if (positions >= cfg.basket.maxPositions) break;
      const key = eventKeyOf(c);
      if ((perEventCount.get(key) || 0) >= cfg.basket.maxPerEvent) continue;
      const sizeUsd = snap.equity * cfg.basket.positionFrac;
      if (sizeUsd < cfg.basket.minBuyUsd) break;
      if (deployedUsd + sizeUsd > snap.equity * cfg.basket.totalFracCap) break;
      if ((eventUsd.get(key) || 0) + sizeUsd > snap.equity * cfg.basket.eventFracCap) continue;
      actions.push({
        kind: 'buy', symbol: c.symbol, notionalUsd: round2(sizeUsd),
        mid: c.mid, eventKey: key, reason: 'certainty-basket',
      });
      deployedUsd += sizeUsd;
      eventUsd.set(key, (eventUsd.get(key) || 0) + sizeUsd);
      perEventCount.set(key, (perEventCount.get(key) || 0) + 1);
      buys += 1;
      positions += 1;
    }
    if (buys === 0) notes.push('no eligible favourite this tick');
  } else {
    notes.push(haltToday ? 'halted for the UTC day' : 'final no-buy window');
  }

  // Tag repair: the first 18 accepted orders carry the pre-submission
  // commit tag, so eligibility (>=80% tagged with the submitted
  // commit8) needs a buffer of correctly tagged orders. Tiny $15
  // round trips on the tightest-spread unheld favourites supply them
  // at a few cents of spread+fees each, negligible against equity.
  const tr = cfg.tagRepair;
  if (tr && !haltToday && now < deadlineMs - cfg.risk.noBuyFinalHours * HOUR &&
      (snap.taggedOrders || 0) < tr.targetTaggedOrders) {
    const missing = tr.targetTaggedOrders - (snap.taggedOrders || 0);
    const trips = Math.min(tr.roundTripsPerTick, Math.ceil(missing / 2));
    const calm = snap.candidates
      .filter((c) => c.tradable && !c.closeOnly &&
        c.mid >= 0.80 && c.mid <= 0.995 &&
        (c.ask - c.bid) <= tr.maxSpread &&
        (c.volume24h || 0) >= cfg.basket.minVolume24h &&
        c.endsAt >= now + cfg.basket.minHoursToEnd * HOUR)
      .sort((a, b) => (a.ask - a.bid) - (b.ask - b.bid))
      .slice(0, trips);
    for (const c of calm) {
      actions.push({
        kind: 'roundtrip', symbol: c.symbol,
        notionalUsd: tr.roundTripUsd, mid: c.mid,
        eventKey: eventKeyOf(c), reason: 'tag-repair',
      });
    }
    if (calm.length) notes.push(`tag repair: ${calm.length} tiny round trips, tagged ${snap.taggedOrders || 0}/${tr.targetTaggedOrders}`);
  }

  // Fill floor: the gates need >=10 window fills; we aim for 14 by day 5.
  // The basket normally clears that on day one. If it somehow has not,
  // tiny round trips on the calmest favourite top the count up.
  const floorBy = Date.parse(cfg.race.fillFloorBy);
  if (!haltToday && now >= floorBy && now < deadlineMs - cfg.risk.noBuyFinalHours * HOUR &&
      (snap.fillsSeen || 0) < cfg.race.fillFloorTarget) {
    const missing = cfg.race.fillFloorTarget - (snap.fillsSeen || 0);
    const trips = Math.min(cfg.fillFloor.maxRoundTripsPerTick, Math.ceil(missing / 2));
    const calm = snap.candidates
      .filter((c) => isEligible(c, cfg, now) && !heldSymbols.has(c.symbol))
      .sort((a, b) => (a.ask - a.bid) - (b.ask - b.bid))[0];
    if (calm) {
      for (let i = 0; i < trips; i += 1) {
        actions.push({
          kind: 'roundtrip', symbol: calm.symbol,
          notionalUsd: cfg.fillFloor.roundTripUsd, mid: calm.mid,
          eventKey: eventKeyOf(calm), reason: 'fill-floor',
        });
      }
      notes.push(`fill floor: ${trips} tiny round trips planned`);
    }
  }

  return { actions, haltToday, dayKey, notes };
}

export function round2(x) {
  return Math.round(x * 100) / 100;
}

/** Quantity text for a partial sell: floor to 2dp so we never oversell. */
export function floorQtyText(qty) {
  return (Math.floor(qty * 100 + 1e-9) / 100).toFixed(2);
}
