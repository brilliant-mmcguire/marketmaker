# Binance grid market maker (BTC/USDT)

Node 18+, no dependencies.

## How it works
- On start, builds 2N+1 geometric price levels around the current price, `GRID_SPACING_PCT` apart.
- Places post-only (LIMIT_MAKER) buys below the price and sells above; the level nearest the price stays empty.
- Each buy fill moves the empty level down one (a sell goes up one level above the fill); each sell fill moves it up one. Every buy→sell or sell→buy round trip earns about one grid step minus fees.
- Polls every `POLL_MS`. Detects fills, cancels any order on the wrong side after a whipsaw, and retries orders the exchange rejected (price moved past the level, or insufficient balance).
- Stops if price falls `STOP_LOSS_PCT` below the lowest level: cancels bot orders and, if `LIQUIDATE_ON_STOP=true`, market-sells the grid's BTC only.
- On Ctrl+C, cancels its own orders (those with clientOrderId prefix `gridmm_`). On restart it cancels leftover bot orders and rebuilds the grid around the new price. Orders you placed manually are never touched.

## Funds needed
- USDT: about `LEVELS_BELOW × ORDER_QTY × price` for the buy side.
- BTC: `LEVELS_ABOVE × ORDER_QTY` for the sell side, or set `AUTO_BUY_BASE=true` to market-buy it.
- Keep a little extra BTC, or pay fees in BNB. Fees charged in BTC on buys can leave a later sell short.

## Run
```bash
# 1. Testnet first (default). Keys from https://testnet.binance.vision
export API_KEY=...
export API_SECRET=...
node grid-bot.js

# 2. Live
BINANCE_TESTNET=false node grid-bot.js
```
For live keys: enable Spot trading only, disable withdrawals, and restrict to your IP.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `SYMBOL` | required | Spot pair, e.g. BTCUSDT |
| `GRID_LEVELS` | 10 | Orders per side (used when the two below aren't set) |
| `LEVELS_BELOW` | GRID_LEVELS | Buy levels below the start price |
| `LEVELS_ABOVE` | GRID_LEVELS | Sell levels above the start price |
| `GAP_LEVELS` | 1 | Empty levels between best bid and best offer |
| `GRID_SPACING_PCT` | 0.5 | % between levels. Must exceed round-trip fees (0.2% at standard rates) |
| `ORDER_QTY` | required | Base asset per order, e.g. 0.0002 BTC (must clear Binance's ~5 USDT min notional) |
| `STOP_LOSS_PCT` | 5 | % below lowest level to stop |
| `LIQUIDATE_ON_STOP` | false | Market-sell grid BTC on stop |
| `AUTO_BUY_BASE` | false | Market-buy BTC for sell side at start |
| `CANCEL_ON_EXIT` | true | Cancel bot orders on exit |
| `POLL_MS` | 3000 | Poll interval |
| `FEE_PCT` | 0.1 | Maker fee %, used for the spacing warning |
| `TRADE_LOG` | trades-SYMBOL.csv | Fill log |

## Multiple pairs
Put the pairs in a JSON file and point `GRID_CONFIG` at it in your `.env`:
```
GRID_CONFIG=grid.config.json
```
`grid.example.json` shows the format. `defaults` applies to every pair, and each pair can override any setting, using the same names as the table above:
```json
{
  "defaults": { "GRID_SPACING_PCT": 0.5, "GAP_LEVELS": 1, "STOP_LOSS_PCT": 5 },
  "pairs": [
    { "SYMBOL": "BTCUSDT", "ORDER_QTY": 0.0002, "LEVELS_BELOW": 15, "LEVELS_ABOVE": 5 },
    { "SYMBOL": "ETHUSDT", "ORDER_QTY": 0.005, "GAP_LEVELS": 2 }
  ]
}
```
- Each pair needs its own `ORDER_QTY`, in that pair's base asset.
- When `GRID_CONFIG` is set, grid settings come only from the JSON file. API keys and `BINANCE_TESTNET` stay in `.env`. Without `GRID_CONFIG`, the bot runs one pair from `.env` as before.
- Pairs start one at a time, so each balance check sees the funds earlier pairs have already locked in orders. A pair that can't start (too little balance, order too small) is skipped and the rest run.
- Each pair has its own stop-loss. A stop on one pair doesn't stop the others.
- Each pair logs fills to its own `trades-SYMBOL.csv`. Log lines are tagged with the symbol.
- Pairs that share a quote asset (e.g. USDT) draw on the same balance. Keep some spare so re-placed orders don't fail for lack of funds.
- All pairs share one API connection. Each pair makes about two requests per poll; if Binance rate-limits, every pair pauses together. With many pairs, raise `POLL_MS`.

## Asymmetric grid
To start near the top of a range, put most levels below the price:
```
LEVELS_BELOW=15
LEVELS_ABOVE=5
```
The grid then spans about 15 steps down and 5 up from the start price. Near the bottom of a range, swap them. The stop-loss is measured from the lowest level, so more levels below also moves the stop lower.

## Gap width
`GAP_LEVELS` sets how many empty levels sit between the best bid and best offer. The gap is centred on the start price.

| GAP_LEVELS | Spread (0.5% spacing) | Profit per round trip | Move needed to complete one |
|---|---|---|---|
| 1 | 2 steps (~1%) | 1 step (~0.5%) | 0.5% |
| 2 | 3 steps (~1.5%) | 2 steps (~1%) | 1% |

A wider gap means fewer trades and lower fee drag, but small oscillations complete fewer round trips and the bot holds more inventory while the price comes back.

## Offline simulation
`node sim.js [ticks] [seed] [drift]` (optionally with `LEVELS_BELOW`, `LEVELS_ABOVE` or `GAP_LEVELS` set) runs the bot against a mock exchange with a mean-reverting price, e.g. `node sim.js 20000 1 -0.0002` for a downtrend.

## Risks
- Trends hurt: in a downtrend the bot buys all the way down and holds BTC at a loss; in an uptrend it sells out and stops earning.
- Grid profit shown in logs is before fees.
- Fills that happen while the bot is down aren't paired on restart. The grid restarts at the current price with your existing balances.
- Untested against the live API from here. Run on testnet first.
