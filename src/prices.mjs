// Public Polymarket prices. predicted.gg serves account and position
// state but no market quotes, so favourite detection reads the public
// Gamma catalogue (market metadata) plus CLOB order books (bid/ask).
// No key is needed for either. predicted.gg names a contract after the
// market slug: upper-cased, non-alphanumerics folded to underscores,
// with a short hash suffix when the name would exceed 64 characters.

import { createHash } from 'node:crypto';

export function symbolFor(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let stem = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = 64 - suffix.length;
  if (stem.length > room) {
    const tag = createHash('sha256').update(`${stem}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    stem = `${stem.slice(0, room - 9).replace(/_+$/, '')}_${tag}`;
  }
  return stem + suffix;
}

async function getJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`price source HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function asList(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value || '[]'); } catch { return []; }
}

/**
 * Join venue instruments to live books. Returns candidate rows for every
 * open contract we can price, favourite and longshot alike; the pure
 * strategy decides which side of the band is worth holding.
 */
export async function pricedCandidates(cfg, instruments) {
  const wanted = new Map();
  for (const inst of instruments) {
    wanted.set(inst.symbol, {
      symbol: inst.symbol,
      tradable: Boolean(inst.tradable),
      closeOnly: Boolean(inst.close_only),
    });
  }

  const meta = new Map(); // symbol -> {token, volume24h, liquidity, endsAt, eventKey}
  for (let page = 0; page < cfg.venue.gammaPages; page += 1) {
    const offset = page * cfg.venue.gammaPageSize;
    const url = `${cfg.venue.gammaBase}/markets?active=true&closed=false` +
      `&order=volume24hr&ascending=false&limit=${cfg.venue.gammaPageSize}&offset=${offset}`;
    const markets = await getJson(url);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      if (!m.slug) continue;
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (tokens.length !== 2) continue;
      const eventKey = m.events?.[0]?.slug || m.events?.[0]?.id || m.slug;
      ['YES', 'NO'].forEach((side, i) => {
        const symbol = symbolFor(m.slug, side, tokens[i]);
        if (!wanted.has(symbol) || meta.has(symbol)) return;
        meta.set(symbol, {
          token: String(tokens[i]),
          volume24h: Number(m.volume24hr) || 0,
          liquidity: m.liquidity == null ? null : Number(m.liquidity),
          endsAt: Date.parse(m.endDate),
          eventKey: String(eventKey),
        });
      });
    }
    if (markets.length < cfg.venue.gammaPageSize) break;
  }

  const rows = [...meta.entries()];
  const books = new Map();
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const docs = await getJson(`${cfg.venue.clobBase}/books`, {
      method: 'POST',
      body: JSON.stringify(chunk.map(([, m]) => ({ token_id: m.token }))),
    });
    for (const doc of docs || []) {
      const bids = (doc.bids || []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks || []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        const bid = Math.max(...bids);
        const ask = Math.min(...asks);
        books.set(String(doc.asset_id), { bid, ask, mid: (bid + ask) / 2 });
      }
    }
  }

  const out = [];
  for (const [symbol, m] of rows) {
    const book = books.get(m.token);
    if (!book) continue;
    out.push({ ...wanted.get(symbol), ...m, ...book });
  }
  return out;
}
