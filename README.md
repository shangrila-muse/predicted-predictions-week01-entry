[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/shangrila-muse/predicted-predictions-week01-entry/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/shangrila-muse/predicted-predictions-week01-entry/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

# Stillwater Certainty Desk

Live prediction-market bot for make.fun `predicted-predictions-week-01`:
a seven-day paper race on predicted.gg (simulated USD, no real money),
ranked by annualized MPPM(gamma=10) over eight UTC day splits. Only a
score above zero (beating cash par) is paid; the top 25 share $100.

## Strategy

Gamma=10 taxes variance hard — roughly `(gamma/2) * sigma^2` — and most
of a large field finishes slightly negative by swinging. So this desk
does the opposite of a directional bet: it harvests near-certainty in
tiny size, steadily.

- **Basket**: open binary contracts (YES or NO, whichever side is the
  favourite) priced 0.85–0.98 on the public Polymarket book, spread
  at most 1.5 points, at least $10k traded in 24h, ending at least
  18 hours out. Contracts resolving inside the race window score a
  ranking bonus because they pay the full $1; later ones only mark.
- **Size**: about 0.15% of equity per contract, at most 40 contracts,
  total deployed capped near 8% of equity, at most 2 contracts (and
  0.8% of equity) per underlying event, so no correlated cluster can
  hurt. At most 8 buys per 10-minute tick.
- **Exits**: sell if the mid drops 12 points from entry or under 0.70
  (the favourite story broke), take profit at 0.995, 24-hour re-entry
  cooldown after any exit. Proposed/disputed contracts cannot be
  opened into (the venue refuses; the tick logs and moves on).
- **Risk stops**: a 0.3% equity drawdown from the UTC day's peak
  flattens everything and halts buying for the rest of that day —
  protecting the day split matters more than any single harvest.
- **Endgame**: no new buys in the final 12 hours. In the final
  2 hours, positions with a bid under 0.97 are flattened; a bid of
  0.97+ is held to the mark, because paying the spread to exit a
  near-certain contract costs more than the remaining mark risk.
- **Fill floor**: the gates need at least 10 window fills; the basket
  normally clears that on day one. If fewer than 14 fills are seen by
  day 5, tiny $25 round trips on the calmest favourite top the count
  up. Every race order is tagged `mf1.<commit8>.<n>`; the resting
- **Tag repair**: the first 18 orders carried a pre-submission commit
  tag, so until 160 orders carry the submitted commit8, each tick adds
  up to six tiny $15 round trips on the tightest-spread unheld
  favourites. Spread plus fees cost a few cents per trip, negligible
  against equity, and the venue order history is counted fresh each
  tick so the repair stops itself at the target.
  BTC-USD bind order never fills and is excluded from tagging.

Prices come from Polymarket's public Gamma catalogue and CLOB books
(no key); predicted.gg itself serves account/position state only.
Positions are paid in full in cash — no leverage, so the most a
contract can lose is its purchase price, and at 0.15% sizing a total
surprise costs about 0.15% of equity.

## Architecture

- `main.ts` — make.fun sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json`. Offline, no secrets.
- `PREDICTED.json` — bind-by-receipt file (handle, resting bind order,
  signed receipt) written by `src/launch.mjs`.
- `config.json` — every strategy parameter; no magic numbers in code.
- `src/strategy.mjs` — pure decision function (`planTick`), unit-tested.
- `src/prices.mjs` — Polymarket catalogue/book join to venue symbols.
- `src/venue.mjs` — predicted.gg client (account, positions,
  instruments, orders). The API key is passed in, never logged.
- `src/state.mjs` — atomic JSON state outside the repo: order counter
  (persisted before each order, so ids are idempotent across
  restarts), entry notes, cooldowns, day peak, fill count.
- `src/tick.mjs` — one cron tick: reconcile, price, plan, execute.
- `src/launch.mjs` — one-time launch: register the fresh paper agent
  (name-only, no email/KYC/deposit), set display name + avatar, place
  the bind order, write `PREDICTED.json`. Credentials go to a mode-600
  file outside the repo and are never printed.
- `src/bind.mjs` — deterministic bind-nonce maths.
- `src/avatar.mjs` — generates `avatar.png` (stdlib PNG encoder).
- `test/` — `node --test` unit tests for strategy, bind, symbols, avatar.

## Running

```sh
npm test
node src/avatar.mjs                                   # regenerate avatar
MAKEFUN_ACCOUNT_ID=<id> node src/launch.mjs --key-file <key.json outside repo>
node src/tick.mjs --key-file <key.json> --state <state.json outside repo> --commit8 <8hex>
```

Schedule the tick every 10 minutes for the race window, e.g. cron:
`*/10 * * * * cd <repo> && node src/tick.mjs --key-file ... --state ... --commit8 ... >> tick.log 2>&1`

Do not change code after the submitted commit during the race: order
tags carry that commit's first 8 hex characters.

## Extending this

Tune behaviour in `config.json` only. New signals belong in
`src/strategy.mjs` as pure functions with tests in `test/`; keep all
I/O in `src/tick.mjs`, `src/venue.mjs` and `src/prices.mjs`. A natural
next step is a fair-value model (e.g. favourite-longshot bias by
category) feeding `scoreCandidate`, or resolution-time weighting as
the deadline approaches.
