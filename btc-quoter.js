// Spot-only inventory-skewed quoter for Binance BTC/USDT.
// Avellaneda–Stoikov-inspired: quotes around a reservation price that is
// skewed away from inventory, with spread scaled by realised volatility.
// Three quote levels per side. Orders follow price when it moves away from
// them and stay put when it moves toward them (follow-only re-quoting).
//
// Node 18+ (uses global fetch). No dependencies.
// Runs in DRY_RUN mode by default: logs intended orders, places nothing.
//
//   BINANCE_KEY=... BINANCE_SECRET=... DRY_RUN=false node quoter.js
//
// This is a sketch, not production code. Test on Binance's spot testnet
// (https://testnet.binance.vision) before using real funds.

const crypto = require("crypto");
const cfg = require('dotenv').config();

// ---------------------------------------------------------------- config
const CFG = {
  symbol: "BTCFDUSD",
  base: "BTC",
  quote: "FDUSD",
  baseUrl: process.env.BINANCE_URL || "https://api.binance.com",
  perpUrl: "https://fapi.binance.com", // read-only signal; set USE_PERP=false if unreachable
  usePerp: true, //process.env.USE_PERP !== "false",
  dryRun: false, //process.env.DRY_RUN !== "false",

  loopMs: 15000,
  volWindow: 60,          // 1m candles used for realised vol
  horizonMin: 5,          // quoting horizon T, minutes

  orderUsdt: 20,          // size of the inner level, in USDT
  // Inventory target and hard band. Two modes:
  //   "base": target and band in BTC. q changes only when you trade.
  //   "frac": target and band as a share of equity held in BTC. Price moves
  //           alone shift q, which adds a rebalancing (mean-reversion) bias.
  inventoryMode: process.env.INVENTORY_MODE || "base",
  targetBase: 0.019,       // "base" mode: BTC you want to hold
  bandBase: 0.007,        // "base" mode: ± BTC before the adding side switches off
  targetBaseFrac: 0.5,    // "frac" mode: target share of equity held in BTC
  band: 0.2,              // "frac" mode: ± share before the adding side switches off

  // Fee-based floor: a round trip pays the maker fee twice and earns
  // 2 × half-spread, so half-spread must be at least the maker fee.
  // Check your fee tier: Account > Dashboard > Fee rate on Binance.
  makerFeeBps: Number(process.env.MAKER_FEE_BPS ?? 7.5), // 0.1% standard; 7.5 if paying in BNB
  edgeBps: 1,             // required profit per fill on top of the fee

  spreadVolMult: 1.0,     // vol half-spread = mult * sigma*sqrt(T)
  skewVolMult: 1.5,       // reservation shift per unit of normalised inventory
  perpWeight: 0.5,        // weight on perp lead signal (0 = ignore)
  basisEmaAlpha: 0.02,

  // Quote ladder: distance as a multiple of the half-spread, size as a
  // multiple of orderUsdt. Inner level fills often; outer levels catch moves.
  levels: [
    { dist: 1, size: 1 },
    { dist: 2, size: 1.2 },
    { dist: 3, size: 1.5 },
  ],

  maxVolBps: 80,          // sit out when sigma*sqrt(T) exceeds this
  maxDrawdownPct: 75,      // kill switch vs. starting equity
  requoteBps: 16,          // follow-only: move an order once price has moved this far away from it
  requoteSizeFrac: 0.25,  // ...or its target size changed by this fraction
};

const KEY = process.env.API_KEY || "";
const SECRET = process.env.API_SECRET || "";

// ---------------------------------------------------------------- REST helpers
async function pub(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

async function signed(method, path, params = {}) {
  const qs = new URLSearchParams({ ...params, timestamp: Date.now(), recvWindow: 5000 }).toString();
  const sig = crypto.createHmac("sha256", SECRET).update(qs).digest("hex");
  const r = await fetch(`${CFG.baseUrl}${path}?${qs}&signature=${sig}`, {
    method,
    headers: { "X-MBX-APIKEY": KEY },
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(body)}`);
  return body;
}

// ---------------------------------------------------------------- market data
async function loadFilters() {
  const info = await pub(`${CFG.baseUrl}/api/v3/exchangeInfo?symbol=${CFG.symbol}`);
  const f = Object.fromEntries(info.symbols[0].filters.map((x) => [x.filterType, x]));
  return {
    tick: Number(f.PRICE_FILTER.tickSize),
    step: Number(f.LOT_SIZE.stepSize),
    minNotional: Number((f.NOTIONAL || f.MIN_NOTIONAL).minNotional),
  };
}

async function book() {
  const b = await pub(`${CFG.baseUrl}/api/v3/ticker/bookTicker?symbol=${CFG.symbol}`);
  return { bid: +b.bidPrice, ask: +b.askPrice, bidQty: +b.bidQty, askQty: +b.askQty };
}

async function perpMid() {
  const b = await pub(`${CFG.perpUrl}/fapi/v1/ticker/bookTicker?symbol=${CFG.symbol}`);
  return (+b.bidPrice + +b.askPrice) / 2;
}

// Realised vol of 1m log returns, scaled to the horizon: sigma * sqrt(T)
async function horizonVol() {
  const k = await pub(`${CFG.baseUrl}/api/v3/klines?symbol=${CFG.symbol}&interval=1m&limit=${CFG.volWindow + 1}`);
  const closes = k.map((c) => +c[4]);
  const rets = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(varr) * Math.sqrt(CFG.horizonMin);
}

// ---------------------------------------------------------------- account
let simBalances = { base: 0.01, quote: 1000 }; // used in dry run only

async function balances() {
  if (CFG.dryRun) return simBalances;
  const acct = await signed("GET", "/api/v3/account");
  const get = (a) => {
    const x = acct.balances.find((b) => b.asset === a);
    return x ? +x.free + +x.locked : 0;
  };
  return { base: get(CFG.base), quote: get(CFG.quote) };
}

// ---------------------------------------------------------------- orders
// Live orders, one per slot ("BUY0".."SELL2"): { price, qty, clientId }
const slots = new Map();

async function openClientIds() {
  if (CFG.dryRun) return new Set([...slots.values()].map((s) => s.clientId));
  const open = await signed("GET", "/api/v3/openOrders", { symbol: CFG.symbol });
  return new Set(open.map((o) => o.clientOrderId));
}

async function cancelAll() {
  slots.clear();
  if (CFG.dryRun) return;
  try {
    await signed("DELETE", "/api/v3/openOrders", { symbol: CFG.symbol });
  } catch (e) {
    if (!String(e).includes("-2011")) throw e; // -2011: no open orders
  }
}

async function cancelSlot(key) {
  const s = slots.get(key);
  slots.delete(key);
  console.log(`  cancel ${key} ${s.qty} @ ${s.price}`);
  if (CFG.dryRun) return;
  try {
    await signed("DELETE", "/api/v3/order", { symbol: CFG.symbol, origClientOrderId: s.clientId });
  } catch (e) {
    if (!String(e).includes("-2011")) throw e; // already filled or gone
  }
}

let orderSeq = 0;
async function placeSlot(key, side, price, qty) {
  const clientId = `mm-${key}-${Date.now()}-${orderSeq++}`;
  console.log(`  place  ${key} ${qty} @ ${price}`);
  if (!CFG.dryRun) {
    // LIMIT_MAKER = post-only: rejected rather than filled as taker
    await signed("POST", "/api/v3/order", {
      symbol: CFG.symbol, side, type: "LIMIT_MAKER",
      price: price.toString(), quantity: qty.toString(), newClientOrderId: clientId,
    });
  }
  slots.set(key, { price, qty, clientId });
}

// ---------------------------------------------------------------- rounding
const dp = (x) => Math.max(0, -Math.floor(Math.log10(x)));
const floorTo = (v, s) => +(Math.floor(v / s) * s).toFixed(dp(s));
const ceilTo = (v, s) => +(Math.ceil(v / s) * s).toFixed(dp(s));

// ---------------------------------------------------------------- core logic
function computeQuotes({ bk, perp, basis, vol, bal, filters }) {
  const mid = (bk.bid + bk.ask) / 2;

  // Microprice: leans toward the side with less resting size
  const micro = (bk.bid * bk.askQty + bk.ask * bk.bidQty) / (bk.bidQty + bk.askQty);

  // Perp lead: deviation of perp from its usual basis, applied to spot
  const lead = perp != null && basis != null ? perp - basis - mid : 0;
  const fair = micro + CFG.perpWeight * lead;

  // Inventory, normalised to [-1, 1] across the band
  const equity = bal.quote + bal.base * mid;
  const baseFrac = (bal.base * mid) / equity;
  const byBase = CFG.inventoryMode === "base";
  const inv = byBase ? bal.base : baseFrac;
  const target = byBase ? CFG.targetBase : CFG.targetBaseFrac;
  const band = byBase ? CFG.bandBase : CFG.band;
  const q = Math.max(-1, Math.min(1, (inv - target) / band));

  // Reservation price shifts against inventory; spread scales with vol,
  // but never below the fee-based floor
  const reservation = fair * (1 - CFG.skewVolMult * q * vol);
  const minHalf = (CFG.makerFeeBps + CFG.edgeBps) / 1e4;
  const half = Math.max(minHalf, CFG.spreadVolMult * vol);

  const maxBid = floorTo(bk.ask - filters.tick, filters.tick); // never cross the book
  const minAsk = ceilTo(bk.bid + filters.tick, filters.tick);
  const unit = CFG.orderUsdt / mid;
  let quoteLeft = bal.quote;
  let baseLeft = bal.base;

  const orders = []; // { key, side, price, qty }
  CFG.levels.forEach((lvl, i) => {
    const bidPx = Math.min(floorTo(reservation * (1 - half * lvl.dist), filters.tick), maxBid);
    const askPx = Math.max(ceilTo(reservation * (1 + half * lvl.dist), filters.tick), minAsk);

    // Asymmetric sizing: smaller on the side that adds to inventory
    let bidQty = floorTo(unit * lvl.size * (1 - q), filters.step);
    let askQty = floorTo(unit * lvl.size * (1 + q), filters.step);

    // Hard band: stop adding beyond it
    if (inv >= target + band) bidQty = 0;
    if (inv <= target - band) askQty = 0;

    // Ladder must fit within balances, inner levels first
    bidQty = Math.max(0, Math.min(bidQty, floorTo(quoteLeft / bidPx, filters.step)));
    askQty = Math.max(0, Math.min(askQty, floorTo(baseLeft, filters.step)));
    if (bidQty * bidPx < filters.minNotional) bidQty = 0;
    if (askQty * askPx < filters.minNotional) askQty = 0;
    quoteLeft -= bidQty * bidPx;
    baseLeft -= askQty;

    orders.push({ key: `BUY${i}`, side: "BUY", price: bidPx, qty: bidQty });
    orders.push({ key: `SELL${i}`, side: "SELL", price: askPx, qty: askQty });
  });

  return { mid, fair, equity, baseFrac, q, half, orders };
}

// Decide which live orders to cancel and which targets to place.
// Follow-only: an order moves only when price has moved AWAY from it by more
// than requoteBps (a bid whose target rose, an ask whose target fell). When
// price moves toward an order it stays put, keeps its queue position, and
// can fill. A size change of > requoteSizeFrac replaces the order, but never
// at a price further from the market than the live one.
function planRequotes(live, targets) {
  const cancel = [];
  const place = [];
  for (const t of targets) {
    const s = live.get(t.key);
    if (!s) {
      if (t.qty > 0) place.push(t);
      continue;
    }
    if (t.qty === 0) {
      cancel.push(t.key);
      continue;
    }
    const isBid = t.side === "BUY";
    const awayBps = (isBid ? t.price / s.price - 1 : 1 - t.price / s.price) * 1e4;
    const sizeMoved = Math.abs(t.qty / s.qty - 1) > CFG.requoteSizeFrac;
    if (awayBps > CFG.requoteBps) {
      cancel.push(t.key);
      place.push(t);
    } else if (sizeMoved) {
      // Keep the closer of the live and target prices, so a resize never retreats
      const price = isBid ? Math.max(s.price, t.price) : Math.min(s.price, t.price);
      cancel.push(t.key);
      place.push({ ...t, price });
    }
  }
  return { cancel, place };
}

// ---------------------------------------------------------------- main loop
async function main() {
  console.log(`Starting ${CFG.symbol} quoter (${CFG.dryRun ? "DRY RUN" : "LIVE"})`);
  if (!["base", "frac"].includes(CFG.inventoryMode)) {
    throw new Error(`INVENTORY_MODE must be "base" or "frac", got "${CFG.inventoryMode}"`);
  }
  console.log(CFG.inventoryMode === "base"
    ? `Inventory target ${CFG.targetBase} ± ${CFG.bandBase} ${CFG.base}`
    : `Inventory target ${CFG.targetBaseFrac * 100}% ± ${CFG.band * 100}% of equity in ${CFG.base}`);
  const filters = await loadFilters();
  await cancelAll(); // start from a clean book
  let basis = null;
  let startEquity = null;
  let lastVolAt = 0;
  let vol = 0;

  const shutdown = async () => {
    console.log("Cancelling orders and exiting");
    await cancelAll().catch(console.error);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);

  while (true) {
    try {
      const bk = await book();
      const mid = (bk.bid + bk.ask) / 2;

      let perp = null;
      if (CFG.usePerp) {
        try {
          perp = await perpMid();
          const b = perp - mid;
          basis = basis == null ? b : basis + CFG.basisEmaAlpha * (b - basis);
        } catch {
          console.warn("Perp data unavailable; continuing without it");
          CFG.usePerp = false;
        }
      }

      if (Date.now() - lastVolAt > 60_000) {
        vol = await horizonVol();
        lastVolAt = Date.now();
      }

      // Drop slots whose orders are no longer open (filled or cancelled)
      const open = await openClientIds();
      for (const [key, s] of slots) {
        if (!open.has(s.clientId)) {
          console.log(`  ${key} ${s.qty} @ ${s.price} no longer open (filled?)`);
          slots.delete(key);
        }
      }

      const bal = await balances();
      const quotes = computeQuotes({ bk, perp, basis, vol, bal, filters });
      startEquity ??= quotes.equity;
      const ddPct = (1 - quotes.equity / startEquity) * 100;

      console.log(
        `mid ${mid.toFixed(2)} fair ${quotes.fair.toFixed(2)} vol ${(vol * 1e4).toFixed(1)}bps ` +
        `half ${(quotes.half * 1e4).toFixed(1)}bps btc ${bal.base.toFixed(5)} (${(quotes.baseFrac * 100).toFixed(1)}%) ` +
        `q ${quotes.q.toFixed(2)} dd ${ddPct.toFixed(2)}% live ${slots.size}`
      );

      // Kill switch
      if (ddPct > CFG.maxDrawdownPct) {
        console.error("Max drawdown hit; stopping");
        await shutdown();
      }

      // Regime filter: sit out in high volatility
      if (vol * 1e4 > CFG.maxVolBps) {
        if (slots.size) console.log("  vol above limit: quotes pulled");
        await cancelAll();
      } else {
        const { cancel, place } = planRequotes(slots, quotes.orders);
        // Cancel first so freed balance is available for new orders
        for (const key of cancel) await cancelSlot(key);
        for (const o of place) await placeSlot(o.key, o.side, o.price, o.qty);
      }
    } catch (e) {
      console.error("Loop error:", e.message);
      await cancelAll().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, CFG.loopMs));
  }
}

if (require.main === module) main();
module.exports = { computeQuotes, planRequotes, CFG };
