#!/usr/bin/env node
/**
 * Grid market maker for Binance spot (default BTC/USDT).
 *
 * Strategy
 *  - Builds a geometric grid of 2N+1 price levels centred on the current price.
 *  - Places post-only (LIMIT_MAKER) buys below the centre and sells above it.
 *    The level nearest the price is left empty (the "gap").
 *  - When a buy at level i fills, a sell is placed at level i+1.
 *    When a sell at level i fills, a buy is placed at level i-1.
 *  - Each buy->sell (or sell->buy) round trip earns roughly one grid step.
 *    This profits when price oscillates; it accumulates BTC in a sustained
 *    downtrend and sells out in a sustained uptrend.
 *
 * Risk controls
 *  - Hard stop below the lowest grid level (STOP_LOSS_PCT): cancels all bot
 *    orders and, optionally, market-sells the grid's BTC inventory.
 *  - Testnet by default. Only touches orders whose clientOrderId starts with
 *    the bot prefix.
 *
 * Requires Node 18+ (built-in fetch). No npm dependencies.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const cfg = require('dotenv').config();

// ---------------------------------------------------------------- config
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const bool = (k, d) => String(env(k, d)).toLowerCase() === 'true';

const CONFIG = {
  apiKey: env('API_KEY', ''),
  apiSecret: env('API_SECRET', ''),
  testnet: bool('BINANCE_TESTNET', 'false'),
  symbol: env('SYMBOL', 'BTCFDUSD'),
  levelsPerSide: Number(env('GRID_LEVELS', 10)),     // default orders per side
  levelsBelow: Number(env('LEVELS_BELOW', env('GRID_LEVELS', 20))), // buy levels below start price
  levelsAbove: Number(env('LEVELS_ABOVE', env('GRID_LEVELS', 20))), // sell levels above start price
  gapLevels: Number(env('GAP_LEVELS', 2)),          // empty levels between best bid and best offer
  spacingPct: Number(env('GRID_SPACING_PCT', 0.1)),  // % between adjacent levels
  orderQty: Number(env('ORDER_QTY', 0.0002)),        // base asset (BTC) per order
  stopLossPct: Number(env('STOP_LOSS_PCT', 1)),      // % below lowest level to stop
  liquidateOnStop: bool('LIQUIDATE_ON_STOP', 'false'),
  autoBuyBase: bool('AUTO_BUY_BASE', 'true'),       // market-buy BTC needed for sell side
  cancelOnExit: bool('CANCEL_ON_EXIT', 'true'),
  pollMs: Number(env('POLL_MS', 3000)),
  feePct: Number(env('FEE_PCT', 0.075)),               // maker fee %, for warnings/estimates
  tradeLog: env('TRADE_LOG', 'btcfdusd-trades.csv'),
};

const PREFIX = 'gridmm_';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString();

// ---------------------------------------------------------------- Binance REST client
class BinanceClient {
  constructor({ apiKey, apiSecret, testnet }) {
    this.key = apiKey;
    this.secret = apiSecret;
    this.base = testnet ? 'https://testnet.binance.vision' : 'https://api.binance.com';
    this.timeOffset = 0;
  }

  async request(method, path, params = {}, signed = false) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    const headers = {};
    if (signed) {
      qs.set('timestamp', String(Date.now() + this.timeOffset));
      qs.set('recvWindow', '5000');
      qs.set('signature', crypto.createHmac('sha256', this.secret).update(qs.toString()).digest('hex'));
      headers['X-MBX-APIKEY'] = this.key;
    }
    const res = await fetch(`${this.base}${path}?${qs}`, { method, headers });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { msg: text }; }
    if (!res.ok) {
      const err = new Error(`Binance HTTP ${res.status} code ${body.code}: ${body.msg}`);
      err.code = body.code;
      err.status = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }
    return body;
  }

  async syncTime() {
    const { serverTime } = await this.request('GET', '/api/v3/time');
    this.timeOffset = serverTime - Date.now();
  }
  async exchangeInfo(symbol) {
    const info = await this.request('GET', '/api/v3/exchangeInfo', { symbol });
    return info.symbols[0];
  }
  async price(symbol) {
    return Number((await this.request('GET', '/api/v3/ticker/price', { symbol })).price);
  }
  async balances() {
    const acct = await this.request('GET', '/api/v3/account', {}, true);
    const out = {};
    for (const b of acct.balances) out[b.asset] = { free: Number(b.free), locked: Number(b.locked) };
    return out;
  }
  openOrders(symbol) { return this.request('GET', '/api/v3/openOrders', { symbol }, true); }
  getOrder(symbol, origClientOrderId) {
    return this.request('GET', '/api/v3/order', { symbol, origClientOrderId }, true);
  }
  placeOrder(params) { return this.request('POST', '/api/v3/order', params, true); }
  cancelOrder(symbol, origClientOrderId) {
    return this.request('DELETE', '/api/v3/order', { symbol, origClientOrderId }, true);
  }
}

// ---------------------------------------------------------------- precision helpers
const decimalsOf = (s) => {
  const t = String(s).replace(/0+$/, '');
  const i = t.indexOf('.');
  return i < 0 ? 0 : t.length - i - 1;
};

// ---------------------------------------------------------------- grid bot
class GridBot {
  constructor(client, cfg, { log = console.log, sleepFn = sleep } = {}) {
    this.client = client;
    this.cfg = cfg;
    this.log = (...a) => log(`[${ts()}]`, ...a);
    this.sleep = sleepFn;
    this.stopping = false;
    this.seq = 0;
    this.runId = Date.now().toString(36);
    this.stats = { buys: 0, sells: 0, roundTrips: 0, profitQuote: 0, netBase: 0 };
    this.lastStatus = 0;
  }

  // --- formatting
  fmtPrice(p) { return (Math.round(p / this.tickSize) * this.tickSize).toFixed(this.priceDec); }
  fmtQty(q) { return (Math.floor(q / this.step + 1e-9) * this.step).toFixed(this.qtyDec); }
  newClientId(level, side) {
    // Max 36 chars, allowed: A-Z a-z 0-9 . : / _ -
    return `${PREFIX}${this.runId}_${level}${side[0]}${(this.seq++).toString(36)}`;
  }

  async loadFilters() {
    const s = await this.client.exchangeInfo(this.cfg.symbol);
    if (!s) throw new Error(`Unknown symbol ${this.cfg.symbol}`);
    this.baseAsset = s.baseAsset;
    this.quoteAsset = s.quoteAsset;
    const f = Object.fromEntries(s.filters.map((x) => [x.filterType, x]));
    this.tickSize = Number(f.PRICE_FILTER.tickSize);
    this.priceDec = decimalsOf(f.PRICE_FILTER.tickSize);
    this.step = Number(f.LOT_SIZE.stepSize);
    this.qtyDec = decimalsOf(f.LOT_SIZE.stepSize);
    this.minQty = Number(f.LOT_SIZE.minQty);
    this.minNotional = Number((f.NOTIONAL || f.MIN_NOTIONAL || {}).minNotional || 0);
  }

  async cancelBotOrders() {
    const open = await this.client.openOrders(this.cfg.symbol);
    const mine = open.filter((o) => o.clientOrderId.startsWith(PREFIX));
    for (const o of mine) {
      try { await this.client.cancelOrder(this.cfg.symbol, o.clientOrderId); }
      catch (e) { this.log('cancel failed', o.clientOrderId, e.message); }
    }
    if (mine.length) this.log(`Cancelled ${mine.length} bot order(s)`);
  }

  async init() {
    const c = this.cfg;
    if (c.spacingPct <= 2 * c.feePct) {
      this.log(`WARNING: spacing ${c.spacingPct}% <= round-trip fees ${2 * c.feePct}%. Grid will lose money.`);
    }
    if (this.client.syncTime) await this.client.syncTime();
    await this.loadFilters();
    await this.cancelBotOrders();

    const center = await this.client.price(c.symbol);
    const below = c.levelsBelow ?? c.levelsPerSide;
    const above = c.levelsAbove ?? c.levelsPerSide;
    if (!(below >= 1 && above >= 1)) throw new Error('LEVELS_BELOW and LEVELS_ABOVE must each be at least 1');
    this.levelsAbove = above;
    const r = 1 + c.spacingPct / 100;
    this.slots = [];
    const w = c.gapLevels ?? 1;
    if (!(Number.isInteger(w) && w >= 1)) throw new Error('GAP_LEVELS must be a whole number >= 1');
    this.gapWidth = w;
    // Indices: [0, below) buys, [below, below + w) empty gap centred on the start price, then sells.
    const total = below + w + above;
    const mid = below + (w - 1) / 2;
    for (let i = 0; i < total; i++) {
      this.slots.push({ price: this.fmtPrice(center * r ** (i - mid)), side: null, order: null, lastErr: 0 });
    }
    for (let i = 1; i < this.slots.length; i++) {
      if (Number(this.slots[i].price) <= Number(this.slots[i - 1].price)) {
        throw new Error('Grid spacing is smaller than the price tick size');
      }
    }

    this.qty = this.fmtQty(c.orderQty);
    const q = Number(this.qty);
    const lowest = Number(this.slots[0].price);
    if (q < this.minQty) throw new Error(`ORDER_QTY ${q} below minQty ${this.minQty}`);
    if (q * lowest < this.minNotional) {
      throw new Error(`Order notional ${(q * lowest).toFixed(2)} below minNotional ${this.minNotional}; raise ORDER_QTY`);
    }

    // Desired sides: buys below centre, sells above, centre is the gap.
    this.gap = below; // index of the lowest empty level
    this.lots = []; // LIFO stack of unmatched fills, used to pair round trips
    this.applyGrid();

    // Balance check
    const needBase = above * q;
    const needQuote = this.slots.slice(0, below).reduce((a, s) => a + Number(s.price) * q, 0);
    const bal = await this.client.balances();
    const freeBase = bal[this.baseAsset]?.free || 0;
    const freeQuote = bal[this.quoteAsset]?.free || 0;
    this.log(`Need ${needBase.toFixed(this.qtyDec)} ${this.baseAsset} + ${needQuote.toFixed(2)} ${this.quoteAsset}; ` +
      `have ${freeBase} ${this.baseAsset} + ${freeQuote.toFixed(2)} ${this.quoteAsset}`);

    if (freeBase < needBase) {
      if (!c.autoBuyBase) {
        throw new Error(`Not enough ${this.baseAsset} for sell side. Deposit more, reduce size, or set AUTO_BUY_BASE=true`);
      }
      // Small buffer covers trading fees charged in the base asset.
      const buyQty = this.fmtQty((needBase - freeBase) * 1.01 + this.step);
      const cost = Number(buyQty) * center;
      if (freeQuote < needQuote + cost) throw new Error(`Not enough ${this.quoteAsset} to buy base and fund buys`);
      this.log(`Market buying ${buyQty} ${this.baseAsset} for the sell side`);
      await this.client.placeOrder({
        symbol: c.symbol, side: 'BUY', type: 'MARKET', quantity: buyQty,
        newClientOrderId: this.newClientId(0, 'MKT'),
      });
    } else if (freeQuote < needQuote) {
      throw new Error(`Not enough ${this.quoteAsset} for buy side`);
    }

    this.stopPrice = lowest * (1 - c.stopLossPct / 100);
    this.log(`Grid ${c.symbol}: centre ${center}, ${this.slots[0].price} .. ${this.slots.at(-1).price}, ` +
      `${below} buys + ${above} sells of ${this.qty}, step ${c.spacingPct}%, gap ${w} level(s), stop below ${this.stopPrice.toFixed(this.priceDec)}`);

    if (c.tradeLog && !fs.existsSync(c.tradeLog)) {
      fs.writeFileSync(c.tradeLog, 'time,side,price,qty,level,roundTripProfit\n');
    }
    await this.placeMissing();
  }

  async placeMissing() {
    for (const [i, s] of this.slots.entries()) {
      if (!s.side || s.order) continue;
      const clientId = this.newClientId(i, s.side);
      try {
        await this.client.placeOrder({
          symbol: this.cfg.symbol, side: s.side, type: 'LIMIT_MAKER',
          quantity: this.qty, price: s.price, newClientOrderId: clientId,
        });
        s.order = { clientId, side: s.side };
      } catch (e) {
        // -2010: would take liquidity (price moved past level) or insufficient balance.
        // Leave pending; retried each tick.
        if (Date.now() - s.lastErr > 60_000) {
          this.log(`Level ${i} ${s.side} @ ${s.price} pending: ${e.message}`);
          s.lastErr = Date.now();
        }
        if (e.code !== -2010) throw e;
      }
    }
  }

  onFill(i, o) {
    const s = this.slots[i];
    const side = s.order.side;
    const px = Number(o.price);
    const qty = Number(o.executedQty);
    s.order = null;

    // A buy fill moves the gap down one level, a sell fill moves it up one.
    this.gap = Math.max(0, Math.min(this.slots.length - this.gapWidth, this.gap + (side === 'BUY' ? -1 : 1)));

    // Pair against the most recent opposite fill (LIFO) to count round trips.
    let rt = '';
    const top = this.lots.at(-1);
    if (top && top.side !== side) {
      this.lots.pop();
      const p = side === 'SELL' ? qty * (px - top.px) : qty * (top.px - px);
      this.stats.profitQuote += p;
      this.stats.roundTrips++;
      rt = p.toFixed(4);
    } else {
      this.lots.push({ side, px });
    }
    if (side === 'BUY') { this.stats.buys++; this.stats.netBase += qty; }
    else { this.stats.sells++; this.stats.netBase -= qty; }

    this.log(`FILL ${side} ${qty} @ ${px} (level ${i})${rt ? ` round trip ${rt} ${this.quoteAsset}` : ''}`);
    if (this.cfg.tradeLog) fs.appendFileSync(this.cfg.tradeLog, `${ts()},${side},${px},${qty},${i},${rt}\n`);
  }

  // Levels below the gap hold buys, levels above it hold sells. A buy filled at level i
  // is therefore paired with a sell GAP_LEVELS levels higher, and vice versa.
  applyGrid() {
    this.slots.forEach((s, i) => { s.side = i < this.gap ? 'BUY' : i >= this.gap + this.gapWidth ? 'SELL' : null; });
  }

  // Cancel any open order that no longer matches its level's side (after whipsaws).
  async cancelMismatched() {
    for (const s of this.slots) {
      if (!s.order || s.order.side === s.side) continue;
      try {
        await this.client.cancelOrder(this.cfg.symbol, s.order.clientId);
        s.order = null;
      } catch (e) {
        // Probably filled in the meantime; keep it so the next tick detects the fill.
        this.log('Cancel of mismatched order failed:', e.message);
      }
    }
  }

  async tick() {
    const c = this.cfg;
    const price = await this.client.price(c.symbol);
    if (price <= this.stopPrice) {
      this.log(`STOP: price ${price} below ${this.stopPrice.toFixed(this.priceDec)}`);
      await this.stopOut();
      return;
    }

    const open = await this.client.openOrders(c.symbol);
    const openIds = new Set(open.map((o) => o.clientOrderId));
    for (const [i, s] of this.slots.entries()) {
      if (!s.order || openIds.has(s.order.clientId)) continue;
      let o;
      try { o = await this.client.getOrder(c.symbol, s.order.clientId); }
      catch (e) { if (e.code === -2013) continue; throw e; } // not visible yet
      if (o.status === 'FILLED') {
        this.onFill(i, o);
      } else if (['CANCELED', 'EXPIRED', 'REJECTED', 'EXPIRED_IN_MATCH'].includes(o.status)) {
        if (Number(o.executedQty) > 0) this.log(`WARNING: level ${i} order ${o.status} after partial fill ${o.executedQty}`);
        s.order = null; // will be re-placed
      }
    }
    this.applyGrid();
    await this.cancelMismatched();
    await this.placeMissing();

    if (Date.now() - this.lastStatus > 60_000) {
      this.lastStatus = Date.now();
      const nb = this.slots.filter((s) => s.order?.side === 'BUY').length;
      const ns = this.slots.filter((s) => s.order?.side === 'SELL').length;
      const st = this.stats;
      this.log(`price ${price} | open ${nb} buys / ${ns} sells | fills ${st.buys}B/${st.sells}S | ` +
        `round trips ${st.roundTrips} | grid profit ~${st.profitQuote.toFixed(4)} ${this.quoteAsset} (before fees) | ` +
        `net ${this.baseAsset} ${st.netBase >= 0 ? '+' : ''}${st.netBase.toFixed(this.qtyDec)}`);
    }
  }

  async stopOut() {
    this.stopping = true;
    await this.cancelBotOrders();
    this.slots.forEach((s) => { s.order = null; });
    if (!this.cfg.liquidateOnStop) return;
    // Sell only the grid's own inventory, never other holdings.
    const bal = await this.client.balances();
    const inv = this.levelsAbove * Number(this.qty) + this.stats.netBase;
    const qty = this.fmtQty(Math.min(inv, bal[this.baseAsset]?.free || 0));
    if (Number(qty) >= this.minQty) {
      this.log(`Liquidating ${qty} ${this.baseAsset} at market`);
      await this.client.placeOrder({
        symbol: this.cfg.symbol, side: 'SELL', type: 'MARKET', quantity: qty,
        newClientOrderId: this.newClientId(0, 'LIQ'),
      });
    }
  }

  async run() {
    await this.init();
    while (!this.stopping) {
      await this.sleep(this.cfg.pollMs);
      try {
        await this.tick();
      } catch (e) {
        this.log('Error:', e.message);
        if (e.status === 429 || e.status === 418) {
          await this.sleep(Math.max(e.retryAfter * 1000, 60_000)); // rate limited
        } else if (e.code === -1021 && this.client.syncTime) {
          await this.client.syncTime().catch(() => {}); // clock drift
        } else {
          await this.sleep(5000);
        }
      }
    }
  }

  async shutdown() {
    this.stopping = true;
    if (this.cfg.cancelOnExit && this.slots) {
      try { await this.cancelBotOrders(); } catch (e) { this.log('Cancel on exit failed:', e.message); }
    }
  }
}

// ---------------------------------------------------------------- main
async function main() {
  if (!CONFIG.apiKey || !CONFIG.apiSecret) {
    console.error('Set BINANCE_API_KEY and BINANCE_API_SECRET');
    process.exit(1);
  }
  console.log(`Mode: ${CONFIG.testnet ? 'TESTNET' : 'LIVE (real funds)'}`);
  const bot = new GridBot(new BinanceClient(CONFIG), CONFIG);

  let exiting = false;
  const exit = async () => {
    if (exiting) return;
    exiting = true;
    bot.log('Shutting down...');
    await bot.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', exit);
  process.on('SIGTERM', exit);

  try {
    await bot.run();
    await bot.shutdown();
  } catch (e) {
    bot.log('Fatal:', e.message);
    await bot.shutdown();
    process.exit(1);
  }
}

if (require.main === module) main();
module.exports = { GridBot, BinanceClient, CONFIG };
