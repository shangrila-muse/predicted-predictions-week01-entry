// Thin predicted.gg client. Paper venue: simulated USD, no real funds.
// The API key is supplied by the caller from a file outside this repo and
// is never logged here.

export class Venue {
  constructor({ base, apiKey }) {
    this.base = base.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async call(path, init = {}) {
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
    if (!res.ok) {
      const detail = typeof body === 'object' ? JSON.stringify(body).slice(0, 300) : String(body);
      throw new Error(`venue HTTP ${res.status} ${path}: ${detail}`);
    }
    return body;
  }

  account() { return this.call('/v1/account'); }
  positions() { return this.call('/v1/positions'); }

  async allItems(path) {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 40; page += 1) {
      const q = `${path}${path.includes('?') ? '&' : '?'}limit=500` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const doc = await this.call(q);
      items.push(...(doc.items || []));
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  orders() { return this.allItems('/v1/orders'); }
  fills() { return this.allItems('/v1/fills'); }

  async openPredictionInstruments() {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 40; page += 1) {
      const q = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const doc = await this.call(q);
      items.push(...(doc.items || []));
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  placeOrder(order) {
    return this.call('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  }
}

/** Normalise the account document to a single equity number. */
export function equityOf(account) {
  const n = Number(account?.equity ?? account?.balance ?? account?.cash ?? NaN);
  return Number.isFinite(n) ? n : NaN;
}

/** Normalise positions to [{symbol, qty, qtyText}]. */
export function positionsOf(doc) {
  return (doc?.items || doc?.positions || [])
    .map((p) => ({
      symbol: String(p.symbol),
      qty: Number(p.qty ?? p.quantity ?? 0),
      qtyText: String(p.qty ?? p.quantity ?? '0'),
    }))
    .filter((p) => p.symbol && p.qty > 0);
}
