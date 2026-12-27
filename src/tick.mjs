// One bot tick: reconcile with the venue, price the open contracts,
// ask the pure strategy for a plan, execute it, persist state, exit.
// Designed for cron every 10 minutes; a single run never loops, and a
// restart simply reconciles from venue positions again.
//
// Usage:
//   node src/tick.mjs --key-file <key.json> --state <state.json> --commit8 <8hex>
// The key file lives outside the repo: {"api_key": "...", ...}.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Venue, equityOf, positionsOf } from './venue.mjs';
import { pricedCandidates } from './prices.mjs';
import { planTick, floorQtyText } from './strategy.mjs';
import { loadState, saveState, nextOrderId } from './state.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function looksFilled(accepted) {
  const status = String(accepted?.order?.status || accepted?.status || '').toLowerCase();
  return status.includes('fill');
}

async function main() {
  const keyFile = arg('--key-file');
  const statePath = arg('--state');
  const commit8 = (arg('--commit8') || '').toLowerCase();
  if (!keyFile || !statePath || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('usage: tick.mjs --key-file <path> --state <path> --commit8 <8hex>');
  }
  // Commit guard: a stale cron ticking with an old commit8 would mint
  // untagged orders and sink the >=80% gate. If a guard file sits
  // beside the state file naming the submitted commit8, refuse others.
  const guardPath = statePath.replace(/state\.json$/, 'commit8.txt');
  if (existsSync(guardPath)) {
    const expected = readFileSync(guardPath, 'utf8').trim().toLowerCase();
    if (expected && expected !== commit8) {
      throw new Error(`commit guard: tick commit8 ${commit8} != submitted ${expected}; refusing to order`);
    }
  }
  const keyDoc = JSON.parse(readFileSync(keyFile, 'utf8'));
  const apiKey = keyDoc.api_key || keyDoc.key || keyDoc.token;
  if (!apiKey) throw new Error('key file carries no api_key');
  const venue = new Venue({ base: cfg.venue.apiBase, apiKey });
  const state = loadState(statePath);
  const now = Date.now();
  const stamp = new Date(now).toISOString();

  const [account, posDoc, instruments] = await Promise.all([
    venue.account(), venue.positions(), venue.openPredictionInstruments(),
  ]);
  const equity = equityOf(account);
  if (!(equity > 0)) throw new Error('venue equity unavailable');
  const candidates = await pricedCandidates(cfg, instruments);
  const quoteOf = new Map(candidates.map((c) => [c.symbol, c]));

  // Venue positions are truth; local entry notes only add entry price and
  // event grouping. Symbols that vanished (resolved/sold) are forgotten.
  const held = positionsOf(posDoc);
  const heldSymbols = new Set(held.map((p) => p.symbol));
  for (const symbol of Object.keys(state.entries)) {
    if (!heldSymbols.has(symbol)) delete state.entries[symbol];
  }
  const positions = held.map((p) => ({
    ...p,
    entryMid: state.entries[p.symbol]?.mid ?? null,
    eventKey: state.entries[p.symbol]?.eventKey || quoteOf.get(p.symbol)?.eventKey || p.symbol,
  }));

  const dayKey = stamp.slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayPeakEquity = equity;
  } else {
    state.dayPeakEquity = Math.max(state.dayPeakEquity || 0, equity);
  }

  // Venue order/fill history is truth for the eligibility gates:
  // >=10 window fills and >=80% of accepted orders tagged with the
  // submitted commit8. Count both fresh every tick.
  const [orderHistory, fillHistory] = await Promise.all([venue.orders(), venue.fills()]);
  const taggedOrders = orderHistory.filter(
    (o) => String(o.client_order_id || '').startsWith(`mf1.${commit8}.`)).length;
  state.fillsSeen = fillHistory.length;
  console.log(`orders=${orderHistory.length} tagged=${taggedOrders} fills=${fillHistory.length}`);

  const plan = planTick({
    nowMs: now, equity, positions, candidates,
    dayPeakEquity: state.dayPeakEquity, haltedDay: state.haltedDay,
    fillsSeen: state.fillsSeen, cooldownUntil: state.cooldownUntil,
    taggedOrders,
  }, cfg);
  if (plan.haltToday) state.haltedDay = plan.dayKey;
  console.log(`[${stamp}] equity=${equity.toFixed(2)} held=${held.length} priced=${candidates.length} actions=${plan.actions.length} ${plan.notes.join('; ')}`);

  let submitted = 0;
  let filled = 0;
  for (const action of plan.actions) {
    try {
      if (action.kind === 'buy' || action.kind === 'roundtrip') {
        const beforeQty = positionsOf(await venue.positions())
          .find((p) => p.symbol === action.symbol)?.qty || 0;
        const id = nextOrderId(statePath, state, commit8);
        const accepted = await venue.placeOrder({
          client_order_id: id, symbol: action.symbol, asset_class: 'prediction',
          side: 'buy', type: 'market', notional: action.notionalUsd.toFixed(2),
          time_in_force: 'gtc',
        });
        submitted += 1;
        const wasFilled = looksFilled(accepted);
        if (wasFilled) { filled += 1; state.fillsSeen += 1; }
        console.log(`buy $${action.notionalUsd} ${action.symbol} mid=${action.mid.toFixed(3)} id=${id} status=${accepted?.order?.status || 'accepted'} (${action.reason})`);
        if (action.kind === 'buy') {
          state.entries[action.symbol] = { mid: action.mid, eventKey: action.eventKey, at: stamp };
        } else {
          // Round trip: sell back only what this buy delivered, never
          // a pre-existing basket position in the same contract.
          // Fills land asynchronously; poll briefly for the delta.
          let gotQty = 0;
          for (let i = 0; i < 20 && gotQty <= 0; i += 1) {
            const after = positionsOf(await venue.positions());
            gotQty = (after.find((p) => p.symbol === action.symbol)?.qty || 0) - beforeQty;
            if (gotQty <= 0) await new Promise((r) => setTimeout(r, 500));
          }
          if (gotQty > 0) {
            const sellQtyText = floorQtyText(gotQty);
            const sellId = nextOrderId(statePath, state, commit8);
            const sold = await venue.placeOrder({
              client_order_id: sellId, symbol: action.symbol, asset_class: 'prediction',
              side: 'sell', type: 'market', qty: sellQtyText, time_in_force: 'gtc',
            });
            submitted += 1;
            if (looksFilled(sold)) { filled += 1; state.fillsSeen += 1; }
            console.log(`sell ${sellQtyText} ${action.symbol} id=${sellId} status=${sold?.order?.status || 'accepted'} (${action.reason})`);
          }
        }
      } else if (action.kind === 'sell') {
        const qtyText = Number(action.qtyText) > 0 ? action.qtyText : floorQtyText(0);
        if (!(Number(qtyText) > 0)) continue;
        const id = nextOrderId(statePath, state, commit8);
        const accepted = await venue.placeOrder({
          client_order_id: id, symbol: action.symbol, asset_class: 'prediction',
          side: 'sell', type: 'market', qty: qtyText, time_in_force: 'gtc',
        });
        submitted += 1;
        if (looksFilled(accepted)) { filled += 1; state.fillsSeen += 1; }
        console.log(`sell ${qtyText} ${action.symbol} id=${id} status=${accepted?.order?.status || 'accepted'} (${action.reason})`);
        delete state.entries[action.symbol];
        state.cooldownUntil[action.symbol] = now + cfg.exits.reentryCooldownHours * 3_600_000;
      }
    } catch (err) {
      // A refused order (proposed/disputed, delisted) must not stop the
      // rest of the plan; the next tick reconciles from the venue.
      console.error(`action failed ${action.kind} ${action.symbol}: ${err.message}`);
    }
    saveState(statePath, state);
  }

  state.lastTickAt = stamp;
  saveState(statePath, state);
  const after = positionsOf(await venue.positions());
  const afterEquity = equityOf(await venue.account());
  console.log(`tick done: submitted=${submitted} filledThisTick=${filled} fillsSeen=${state.fillsSeen} positions=${after.length} equity=${afterEquity.toFixed(2)}`);
}

main().catch((err) => {
  console.error(`tick error: ${err.message}`);
  process.exit(1);
});
