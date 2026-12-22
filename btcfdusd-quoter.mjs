// Avellaneda-Stoikov quoter for Binance SPOT. Node 22+, no dependencies.
//
//   node quoter.mjs                          paper mode (live prices, no keys)
//   node --env-file=.env quoter.mjs          settings and keys from .env
//
// Prices are handled in basis points (bps) around mid, inventory in lots:
//   q            = (BTC held - TARGET_BTC) / LOT_BTC
//   reservation  = mid - q * gamma * sigma^2 * T
//   half-spread  = maker fee + gamma * sigma^2 * T / 2 + ln(1 + gamma / kappa) / gamma
// T is a constant rolling horizon, because crypto has no closing time.
import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

//process.loadEnvFile(new URL('.env', import.meta.url));
process.loadEnvFile();

// ---------- configuration ----------
const env = process.env;
function num(name, fallback, { min = -Infinity, above = -Infinity } = {}) {
  const raw = env[name];
  const v = raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  if (v === undefined) return undefined;
  if (!Number.isFinite(v) || v < min || v <= above) throw new Error(`Invalid ${name}: ${raw}`);
  return v;
}

const MODE = env.MODE || 'live';
const HOSTS = {
  paper: ['https://data-api.binance.vision', 'wss://data-stream.binance.vision'],
  testnet: ['https://testnet.binance.vision', 'wss://stream.testnet.binance.vision'],
  live: ['https://api.binance.com', 'wss://stream.binance.com:9443'],
};
if (!Object.hasOwn(HOSTS, MODE)) throw new Error('MODE must be paper, testnet or live');
const [REST, WS] = HOSTS[MODE];

const SYMBOL = 'BTCFDUSD';
const PREFIX = 'asq-'; // marks this bot's orders; other orders are never touched
const cfg = {
  lot: num('LOT_BTC', 0.0002, { above: 0 }),
  maxLots: num('MAX_LOTS', 5, { min: 1 }),
  target: num('TARGET_BTC', MODE === 'paper' ? 0 : 0.02, { min: 0 }),
  gamma: num('GAMMA', 0.05, { above: 0 }), //        risk aversion, per bps per lot
  kappa: num('KAPPA', 0.3, { above: 0 }), //         fill-rate decay, per bps
  horizon: num('HORIZON_SEC', 60, { above: 0 }), //  T
  volHalfLife: num('VOL_HALFLIFE_SEC', 60, { above: 0 }),
  warmup: num('WARMUP_SEC', 60, { min: 5 }),
  feeBps: num('MAKER_FEE_BPS', 1.5), //        default: read from the account
  requoteBps: num('REQUOTE_BPS', 6, { min: 0 }),
  intervalMs: num('INTERVAL_MS', 2000, { min: 500 }),
  staleMs: num('STALE_MS', 10_000, { min: 1000 }),
  maxLoss: num('MAX_LOSS_USDT', 20, { above: 0 }),
};
if (MODE !== 'paper') {
  if (!env.API_KEY || !env.API_SECRET) throw new Error('Set API_KEY and API_SECRET');
  if (cfg.target === undefined) throw new Error('Set TARGET_BTC, the BTC balance to steer towards');
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
class Fatal extends Error {}

// ---------- strategy ----------
// EWMA variance of mid returns, in bps^2 per second.
class Volatility {
  variance = 0;
  seconds = 0;
  update(mid, now) {
    if (this.mid) {
      const dt = (now - this.at) / 1000;
      if (dt <= 0) return;
      const ret = Math.log(mid / this.mid) * 1e4;
      this.seconds += dt;
      // The max() makes this a plain average until enough history has built up.
      const w = Math.max(1 - 0.5 ** (dt / cfg.volHalfLife), dt / this.seconds);
      this.variance += w * ((ret * ret) / dt - this.variance);
    }
    this.mid = mid;
    this.at = now;
  }
}

function computeQuotes({ bid, ask }, q, variance, feeBps) {
  const mid = (bid + ask) / 2;
  const risk = cfg.gamma * variance * cfg.horizon;
  const reservation = mid * (1 - (q * risk) / 1e4);
  const halfBps = feeBps + risk / 2 + Math.log(1 + cfg.gamma / cfg.kappa) / cfg.gamma;
  const half = (mid * halfBps) / 1e4;
  return {
    reservation,
    halfBps,
    // Never quote through the best bid/ask, so orders stay passive.
    BUY: Math.min(reservation - half, bid),
    SELL: Math.max(reservation + half, ask),
  };
}

// ---------- REST client ----------
class ApiError extends Error {
  constructor(status, body, retryAfter) {
    super(`HTTP ${status} ${body?.code ?? ''} ${body?.msg ?? ''}`);
    this.status = status;
    this.code = body?.code;
    this.retryAfter = retryAfter;
  }
}

let clockOffset = 0;
async function api(method, path, params = {}, signed = false) {
  const query = new URLSearchParams(params);
  const headers = {};
  if (signed) {
    query.set('recvWindow', '5000');
    query.set('timestamp', String(Date.now() + clockOffset));
    query.set('signature', createHmac('sha256', env.API_SECRET).update(query.toString()).digest('hex'));
    headers['X-MBX-APIKEY'] = env.API_KEY;
  }
  const res = await fetch(`${REST}${path}?${query}`, { method, headers, signal: AbortSignal.timeout(5000) });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body, Number(res.headers.get('retry-after')) || 0);
  if (body === null) throw new Error(`Unreadable response from ${path}`);
  return body;
}

async function syncClock() {
  const start = Date.now();
  const { serverTime } = await api('GET', '/api/v3/time');
  clockOffset = Math.round(serverTime - (start + Date.now()) / 2);
}

// ---------- exchanges: real and paper, same interface ----------
class BinanceExchange {
  async feeBps() {
    const c = await api('GET', '/api/v3/account/commission', { symbol: SYMBOL }, true);
    const parts = [c.standardCommission, c.specialCommission, c.taxCommission].filter(Boolean);
    const rate = (k) => parts.reduce((s, p) => s + Number(p[k] ?? 0), 0);
    return (rate('maker') + Math.max(rate('buyer'), rate('seller'))) * 1e4;
  }
  async balances() {
    const { balances } = await api('GET', '/api/v3/account', { omitZeroBalances: 'true' }, true);
    const get = (asset) => {
      const b = balances.find((x) => x.asset === asset);
      return b ? { free: Number(b.free), total: Number(b.free) + Number(b.locked) } : { free: 0, total: 0 };
    };
    return { btc: get('BTC'), usdt: get('FDUSD') };
  }
  async openOrders() {
    const orders = await api('GET', '/api/v3/openOrders', { symbol: SYMBOL }, true);
    return orders
      .filter((o) => o.clientOrderId.startsWith(PREFIX))
      .map((o) => ({ id: o.orderId, side: o.side, price: Number(o.price), left: o.origQty - o.executedQty }));
  }
  // Returns false if the order was already gone, which usually means it filled.
  async cancel(order) {
    try {
      await api('DELETE', '/api/v3/order', { symbol: SYMBOL, orderId: order.id }, true);
      return true;
    } catch (e) {
      if (e.code === -2011) return false;
      throw e;
    }
  }
  async place(side, price, quantity) {
    try {
      await api('POST', '/api/v3/order', {
        symbol: SYMBOL, side, type: 'LIMIT_MAKER', price, quantity,
        newClientOrderId: `${PREFIX}${side[0]}-${Date.now()}`,
        newOrderRespType: 'ACK',
      }, true);
      return true;
    } catch (e) {
      if (e.code !== -2010) throw e; // -2010: would have crossed, or not enough balance
      log(`${side} rejected: ${e.message}`);
      return false;
    }
  }
}

// Fills an order only when the market trades through it. Ignores latency.
class PaperExchange {
  btc = cfg.target + cfg.lot * cfg.maxLots;
  usdt = 1e6;
  orders = [];
  nextId = 1;
  async feeBps() { return 10; }
  onBook({ bid, ask }) {
    this.orders = this.orders.filter((o) => {
      if (o.side === 'BUY' ? ask > o.price : bid < o.price) return true;
      const sign = o.side === 'BUY' ? 1 : -1;
      this.btc += sign * o.left;
      this.usdt -= sign * o.left * o.price + (o.left * o.price * feeBps) / 1e4;
      return false;
    });
  }
  async balances() {
    // Paper stock is offset so that asks can be quoted from the start.
    const spare = cfg.lot * cfg.maxLots;
    return { btc: { free: this.btc, total: this.btc - spare }, usdt: { free: this.usdt, total: this.usdt } };
  }
  async openOrders() { return [...this.orders]; }
  async cancel(order) {
    const before = this.orders.length;
    this.orders = this.orders.filter((o) => o.id !== order.id);
    return this.orders.length < before;
  }
  async place(side, price, quantity) {
    this.orders.push({ id: this.nextId++, side, price: Number(price), left: Number(quantity) });
    return true;
  }
}

// ---------- market data ----------
let book = null; // { bid, ask, at }
let socket;
let stopping = false;
function connect() {
  if (stopping) return;
  const ws = new WebSocket(`${WS}/ws/${SYMBOL.toLowerCase()}@bookTicker`);
  socket = ws;
  let done = false;
  const reconnect = () => {
    if (done) return;
    done = true;
    if (socket !== ws || stopping) return;
    log('Market data disconnected, reconnecting');
    setTimeout(connect, 1000);
  };
  ws.onmessage = ({ data }) => {
    if (socket !== ws) return;
    const m = JSON.parse(data);
    if (m.s !== SYMBOL) return;
    book = { bid: Number(m.b), ask: Number(m.a), at: Date.now() };
    exchange.onBook?.(book);
  };
  ws.onclose = reconnect;
  ws.onerror = reconnect;
}

// ---------- quoting loop ----------
const exchange = MODE === 'paper' ? new PaperExchange() : new BinanceExchange();
const vol = new Volatility();
let feeBps, rules, baseline, lastQ, lastStatus = 0, wasStale = false;

async function loadRules() {
  const info = await api('GET', '/api/v3/exchangeInfo', { symbol: SYMBOL });
  const filter = (type) => info.symbols[0].filters.find((f) => f.filterType === type) ?? {};
  const decimals = (s) => (s.replace(/0+$/, '').split('.')[1] ?? '').length;
  const { tickSize } = filter('PRICE_FILTER');
  const { stepSize, minQty } = filter('LOT_SIZE');
  const minNotional = Number(filter('NOTIONAL').minNotional ?? filter('MIN_NOTIONAL').minNotional ?? 0);
  const steps = Math.floor(cfg.lot / Number(stepSize) + 1e-9);
  const qty = (steps * Number(stepSize)).toFixed(decimals(stepSize));
  if (Number(qty) < Number(minQty) || Number(qty) <= 0) throw new Fatal(`LOT_BTC is below the minimum ${minQty}`);
  return {
    qty,
    minNotional,
    // Bids round down and asks round up, so rounding never narrows the spread.
    price(side, p) {
      const ticks = p / Number(tickSize);
      const n = side === 'BUY' ? Math.floor(ticks + 1e-6) : Math.ceil(ticks - 1e-6);
      return (n * Number(tickSize)).toFixed(decimals(tickSize));
    },
  };
}

async function cancelAll() {
  for (const o of await exchange.openOrders()) await exchange.cancel(o);
}

async function cycle() {
  const now = Date.now();
  if (!book || now - book.at > cfg.staleMs) {
    if (!wasStale) log('No fresh market data, pulling quotes');
    wasStale = true;
    await cancelAll();
    if (book) { // the socket may be silently dead, so replace it
      book = null;
      const old = socket;
      connect();
      old.close();
    }
    return;
  }
  wasStale = false;
  vol.update((book.bid + book.ask) / 2, now);
  if (vol.seconds < cfg.warmup) return;

  const orders = await exchange.openOrders();
  const bal = await exchange.balances();
  const q = (bal.btc.total - cfg.target) / cfg.lot;
  if (Math.abs(q) > cfg.maxLots + 2) {
    throw new Fatal(`Inventory is ${q.toFixed(1)} lots from TARGET_BTC, over the limit. Check TARGET_BTC (BTC held: ${bal.btc.total})`);
  }

  // Trading P&L since start: the starting BTC holding's own price moves are excluded.
  const top = { ...book }; // latest book, after the requests above
  const mid = (top.bid + top.ask) / 2;
  baseline ??= { btc: bal.btc.total, usdt: bal.usdt.total };
  const pnl = bal.usdt.total - baseline.usdt + (bal.btc.total - baseline.btc) * mid;
  if (pnl < -cfg.maxLoss) throw new Fatal(`Loss limit reached: ${pnl.toFixed(2)} FDUSD`);

  const quotes = computeQuotes(top, q, vol.variance, feeBps);
  const qty = Number(rules.qty);
  const lots = qty / cfg.lot;
  const toPlace = [];
  for (const side of ['BUY', 'SELL']) {
    const buy = side === 'BUY';
    const price = rules.price(side, quotes[side]);
    const allowed = (buy ? q + lots : -q + lots) <= cfg.maxLots + 1e-9;
    const mine = orders.filter((o) => o.side === side);
    const [current, ...extra] = mine;
    const drift = current ? (Math.abs(current.price - price) / mid) * 1e4 : Infinity;
    const keep = allowed && drift <= cfg.requoteBps;

    let clean = true;
    for (const o of keep ? extra : mine) clean = (await exchange.cancel(o)) && clean;
    // If a cancel missed, the order probably filled: re-read inventory before quoting again.
    if (keep || !allowed || !clean) continue;

    const released = mine.reduce((s, o) => s + o.left * (buy ? o.price : 1), 0);
    const paper = MODE === 'paper';
    const available = (buy ? bal.usdt.free : bal.btc.free) + (paper ? 0 : released);
    const enough = available >= (buy ? qty * price : qty);
    if (enough && qty * price >= rules.minNotional) toPlace.push([side, price]);
  }
  for (const [side, price] of toPlace) {
    if (!stopping) await exchange.place(side, price, rules.qty);
  }

  if (lastQ !== undefined && Math.abs(q - lastQ) > 1e-6) log(`FILL inventory ${lastQ.toFixed(2)} -> ${q.toFixed(2)} lots`);
  if (q !== lastQ || now - lastStatus >= 5000) {
    lastStatus = now;
    log(`mid ${mid.toFixed(2)} | res ${quotes.reservation.toFixed(2)} | bid ${rules.price('BUY', quotes.BUY)}`,
      `ask ${rules.price('SELL', quotes.SELL)} | half ${quotes.halfBps.toFixed(1)}bps`,
      `| vol ${Math.sqrt(vol.variance).toFixed(2)}bps/√s | q ${q.toFixed(2)} | pnl ${pnl.toFixed(2)}`);
  }
  lastQ = q;
}

async function shutdown() {
  stopping = true;
  socket?.close();
  for (let i = 0; i < 6; i++) {
    try {
      await cancelAll();
      await sleep(500); // catches an order whose placement was still in flight
      if ((await exchange.openOrders()).length === 0) return log('Stopped, no bot orders left open');
    } catch (e) {
      log(`Cancel failed: ${e.message}`);
      await sleep(Math.max(e.retryAfter ?? 0, 1) * 1000);
    }
  }
  log('WARNING: could not confirm that all orders are cancelled. Check Binance now.');
  process.exitCode = 1;
}

async function main() {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; });
  await syncClock();
  rules = await loadRules();
  feeBps = cfg.feeBps ?? (await exchange.feeBps());
  log(`${MODE.toUpperCase()} ${SYMBOL} | lot ${rules.qty} | max ±${cfg.maxLots} lots | target ${cfg.target} BTC | maker fee ${feeBps}bps`);
  await cancelAll(); // leftovers from an earlier crash
  book = null;
  connect();
  await sleep(2000);
  log(`Measuring volatility for ${cfg.warmup}s before quoting`);

  let failures = 0;
  let lastSync = Date.now();
  while (!stopping) {
    const started = Date.now();
    try {
      if (started - lastSync > 30 * 60_000) {
        await syncClock();
        lastSync = started;
      }
      await cycle();
      failures = 0;
    } catch (e) {
      if (e instanceof Fatal || ++failures >= 5) {
        log(`STOPPING: ${e.message}`);
        process.exitCode = 1;
        break;
      }
      log(`Error ${failures}/5: ${e.message}`);
      if (e.code === -1021) await syncClock().catch(() => {});
      // 429/418 are rate limits: wait as long as Binance asks.
      await sleep(Math.max(e.retryAfter ?? 0, failures) * 1000);
    }
    await sleep(Math.max(0, cfg.intervalMs - (Date.now() - started)));
  }
  await shutdown();
}

main().catch((e) => {
  log(`FAILED: ${e.message}`);
  process.exit(1);
});
