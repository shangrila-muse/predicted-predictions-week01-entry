// Restart-safe bot state, kept in a JSON file outside the repository.
// Writes are atomic (temp file + rename) so a killed tick never leaves a
// torn file, and the order counter is persisted before any order is sent,
// which makes client_order_id allocation idempotent across restarts.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export function blankState() {
  return {
    counter: 0,
    fillsSeen: 0,
    entries: {},        // symbol -> {mid, eventKey, at}
    cooldownUntil: {},  // symbol -> epoch ms
    dayKey: null,
    dayPeakEquity: 0,
    haltedDay: null,
    lastTickAt: null,
  };
}

export function loadState(path) {
  try {
    return { ...blankState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return blankState();
  }
}

export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Allocate the next tagged client_order_id, persisting before use. */
export function nextOrderId(path, state, commit8) {
  state.counter += 1;
  saveState(path, state);
  return `mf1.${commit8}.${state.counter}`;
}
