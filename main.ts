// Pump.fun 6h Paper Sprint — a selective momentum bot.
//
// Idea: most fresh pump.fun coins die within minutes, so the bot never chases
// a coin blind. It watches every new curve from its CreateEvent and only buys
// once the crowd has already proven the coin: price up >= 8% from its birth
// price, at least 5 buy trades from at least 3 distinct buyers, and real SOL
// reserves showing real money in. It then rides the move with a hard take
// profit, a trailing stop, a hard stop loss and a maximum hold time, and it
// recycles the freed slot into the next fresh coin. Small fixed size
// (0.05 SOL) keeps every loss bounded and lets the bot cover the 20-coin
// guardrail with room to spare.
//
// Everything is deterministic: no clock, no randomness, no environment reads.
// The only inputs are the harness batches, so two runs produce identical
// action logs.
//
// Run: node main.ts
// Self-test: node main.ts --verify

import {
  BotState,
  runBot,
  type Batch,
  type BotState,
  type Done,
  type Hello,
  type OrderInput,
} from './vendor/makefun-bot.ts';
import { execFileSync } from 'node:child_process';

// ---------------------------------------------------------------- tuning
const BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per entry
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail: round trip >= 0.01 SOL
const MIN_REAL_SOL_RESERVES = 300_000_000n; // 0.3 SOL of real reserves = traction
const MOMENTUM_RATIO = 1.08; // price must be >= 8% above birth price
const MIN_BUY_TRADES = 5; // buy trades seen on the curve
const MIN_DISTINCT_BUYERS = 3; // distinct wallets buying
const MAX_BUY_AGE_SLOTS = 2400; // only buy coins younger than this
const TAKE_PROFIT = 1.5; // sell at +50% over cost basis
const TRAILING_STOP = 0.8; // sell at 20% below the peak since entry
const STOP_LOSS = 0.7; // sell at -30% under cost basis
const MAX_HOLD_SLOTS = 7200; // exit at market after this many slots
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

// ---------------------------------------------------------------- per-mint bookkeeping
interface Watch {
  birthPrice: number;
  birthSlot: number;
  buyTrades: number;
  buyers: Set<string>;
  buyVolumeLamports: bigint;
  complete: boolean;
  bought: boolean;
  done: boolean;
  pendingBuy: boolean;
}

interface Entry {
  mint: string;
  entrySlot: number;
  peakPrice: number;
  costPerToken: number;
}

const watches = new Map<string, Watch>();
const entries = new Map<string, Entry>();
let decidedBuys = 0;
let decidedSells = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
}

function syncEntries(state: BotState): void {
  // A position the account reports that we have no entry for is a fresh fill.
  for (const [mint, pos] of state.positions) {
    if (!entries.has(mint)) {
      const tokens = Number(pos.token_amount);
      const costPerToken = tokens > 0 ? Number(pos.cost_lamports) / tokens : 0;
      entries.set(mint, {
        mint,
        entrySlot: state.slot,
        peakPrice: curvePrice(state, mint),
        costPerToken,
      });
      const w = watches.get(mint);
      if (w !== undefined) {
        w.bought = true;
        w.pendingBuy = false;
      }
    }
  }
  // A position that vanished was sold or closed by the harness: no re-entry.
  for (const [mint, entry] of entries) {
    if (!state.positions.has(mint)) {
      entries.delete(mint);
      const w = watches.get(mint);
      if (w !== undefined) w.done = true;
      void entry;
    }
  }
}

function watchEvents(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!watches.has(e.mint)) {
        watches.set(e.mint, {
          birthPrice: priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          ),
          birthSlot: e.slot,
          buyTrades: 0,
          buyers: new Set<string>(),
          buyVolumeLamports: 0n,
          complete: false,
          bought: false,
          done: false,
          pendingBuy: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let w = watches.get(e.mint);
      if (w === undefined) {
        w = {
          birthPrice: priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          ),
          birthSlot: e.slot,
          buyTrades: 0,
          buyers: new Set<string>(),
          buyVolumeLamports: 0n,
          complete: false,
          bought: false,
          done: false,
          pendingBuy: false,
        };
        watches.set(e.mint, w);
      }
      if (e.is_buy) {
        w.buyTrades += 1;
        w.buyers.add(e.user);
        w.buyVolumeLamports += BigInt(e.sol_amount);
      }
    } else if (e.event === 'CompleteEvent') {
      const w = watches.get(e.mint);
      if (w !== undefined) w.complete = true;
    }
  }
}

function decideSells(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, entry] of entries) {
    const pos = state.positions.get(mint);
    if (pos === undefined) continue;
    const price = curvePrice(state, mint);
    if (price <= 0 || entry.costPerToken <= 0) continue;
    if (price > entry.peakPrice) entry.peakPrice = price;
    const ratio = price / entry.costPerToken;
    const age = state.slot - entry.entrySlot;
    const takeProfit = ratio >= TAKE_PROFIT;
    const stopLoss = ratio <= STOP_LOSS;
    const trailing = price <= entry.peakPrice * TRAILING_STOP && ratio > 1.0;
    const stale = age >= MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || trailing || stale) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      decidedSells += 1;
    }
  }
  return orders;
}

function decideBuys(state: BotState, freeSlots: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (freeSlots <= 0) return orders;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  for (const [mint, curve] of state.curves) {
    if (orders.length >= freeSlots) break;
    if (orders.length >= maxOrders) break;
    const w = watches.get(mint);
    if (w === undefined || w.complete || w.bought || w.done || w.pendingBuy) continue;
    if (curve.complete) continue;
    if (state.slot - w.birthSlot > MAX_BUY_AGE_SLOTS) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL_RESERVES) continue;
    if (w.buyTrades < MIN_BUY_TRADES || w.buyers.size < MIN_DISTINCT_BUYERS) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || price < w.birthPrice * MOMENTUM_RATIO) continue;
    let size = BUY_LAMPORTS;
    const cap = state.maxBuyLamports(mint);
    if (cap < size) size = cap;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (state.freeCashLamports() - BigInt(orders.length) * (size + txFee) < size + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    w.pendingBuy = true;
    decidedBuys += 1;
  }
  return orders;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  syncEntries(state);
  watchEvents(state, batch);
  const sells = decideSells(state);
  const maxOpen = state.hello.caps.max_open_positions;
  const freeSlots = maxOpen - state.committedPositionCount();
  const buys = decideBuys(state, Math.max(0, freeSlots));
  return [...sells, ...buys];
}

function onDone(state: BotState, done: Done): void {
  console.error(
    `done: cash=${done.account.cash_lamports} positions=${done.account.positions.length} ` +
      `buys=${decidedBuys} sells=${decidedSells} batches=${state.seq + 1}`,
  );
}

// ---------------------------------------------------------------- --verify
// Self-test: drives the strategy through a fixed synthetic sequence and
// checks the decisions. No clock, no randomness, no network. Run twice and
// the outputs must be byte-identical (determinism is graded: two runs of
// the entry must produce identical action logs).

const MINT_A = 'A'.repeat(44);
const MINT_B = 'B'.repeat(44);
const USER_1 = 'C'.repeat(44);
const USER_2 = 'D'.repeat(44);
const USER_3 = 'E'.repeat(44);

const BIRTH_VSOL = 30_000_000_000n;
const BIRTH_VTOK = 1_073_000_000_000_000n;
const K = BIRTH_VSOL * BIRTH_VTOK;

function fakeHello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '1',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

function curveAt(priceRatio: number): { vSol: bigint; vTok: bigint } {
  // Constant-product walk: price ratio = factor^2, so factor = sqrt(ratio).
  const factor = Math.sqrt(priceRatio);
  const vSol = BigInt(Math.round(Number(BIRTH_VSOL) * factor));
  const vTok = K / vSol;
  return { vSol, vTok };
}

function tradeEvent(
  mint: string,
  slot: number,
  isBuy: boolean,
  user: string,
  priceRatio: number,
  realSol: bigint,
): Record<string, unknown> {
  const { vSol, vTok } = curveAt(priceRatio);
  return {
    event: 'TradeEvent',
    mint,
    sol_amount: '10000000',
    token_amount: '1000000000',
    is_buy: isBuy,
    user,
    timestamp: '1793588943',
    virtual_sol_reserves: vSol.toString(),
    virtual_token_reserves: vTok.toString(),
    real_sol_reserves: realSol.toString(),
    real_token_reserves: '1000000000000',
    fee_recipient: USER_1,
    fee_basis_points: '95',
    fee: '1000',
    creator: USER_1,
    creator_fee_basis_points: '30',
    creator_fee: '300',
    track_volume: true,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: realSol.toString(),
    last_update_timestamp: '1793588943',
    ix_name: 'buy',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: 'So11111111111111111111111111111111111111112',
    quote_amount: '10000000',
    virtual_quote_reserves: vSol.toString(),
    real_quote_reserves: realSol.toString(),
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
    slot,
    signature: 'x'.repeat(88),
    block_time: 1793588943,
    chain_seq: slot,
  };
}

function createEvent(mint: string, slot: number): Record<string, unknown> {
  return {
    event: 'CreateEvent',
    name: 'Test',
    symbol: 'TEST',
    uri: 'https://example.invalid/t.json',
    mint,
    bonding_curve: USER_1,
    user: USER_1,
    creator: USER_1,
    timestamp: '1793588943',
    virtual_token_reserves: BIRTH_VTOK.toString(),
    virtual_sol_reserves: BIRTH_VSOL.toString(),
    real_token_reserves: '1000000000000',
    token_total_supply: BIRTH_VTOK.toString(),
    token_program: USER_1,
    is_mayhem_mode: false,
    is_cashback_enabled: false,
    quote_mint: 'So11111111111111111111111111111111111111112',
    virtual_quote_reserves: BIRTH_VSOL.toString(),
    creator_fee_bps: 30,
    is_holder_reward: false,
    depth: 1,
    slot,
    signature: 'y'.repeat(88),
    block_time: 1793588943,
    chain_seq: slot,
  };
}

function realSolFor(priceRatio: number): bigint {
  // Net SOL inflow that produced this price ratio on a fresh curve:
  // virtual SOL grows by factor sqrt(ratio), real reserves ≈ the inflow.
  return BigInt(Math.round(30_000_000_000 * (Math.sqrt(priceRatio) - 1)));
}

function verifySequence(): void {
  // MINT_A: fresh coin, 5 buys from 3 distinct wallets, price +22% -> buy.
  // MINT_B: one sell, price -5% -> never bought.
  // Then the MINT_A buy fills, price runs to +90% over birth -> take-profit sell.
  const state = new BotState(fakeHello());
  const users = [USER_1, USER_2, USER_3, USER_1, USER_2];
  const batches: Batch[] = [];
  batches.push({
    type: 'batch',
    seq: 0,
    slot: 100,
    events: [createEvent(MINT_A, 100), createEvent(MINT_B, 100)] as never,
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
  });
  for (let i = 1; i <= 5; i++) {
    const ratio = 1.02 ** (2 * i);
    batches.push({
      type: 'batch',
      seq: i,
      slot: 100 + i,
      events: [
        tradeEvent(MINT_A, 100 + i, true, users[i - 1], ratio, realSolFor(ratio)),
        ...(i === 1 ? [tradeEvent(MINT_B, 101, false, USER_1, 0.95, 100_000_000n)] : []),
      ] as never,
      marks: [],
      fills: [],
      account: { cash_lamports: '10000000000', positions: [] },
    });
  }
  // Batch 6: the batch-5 buy (client_id o1, first order assigned) fills.
  // Buy size is capped at 1% of real reserves: realSolFor(1.02^10) lamports.
  const buySize = (realSolFor(1.02 ** 10) * 100n) / 10000n;
  const buyTokens = 916_000_000_000n;
  const buyCost = buySize + 275_760n;
  batches.push({
    type: 'batch',
    seq: 6,
    slot: 106,
    events: [tradeEvent(MINT_A, 106, true, USER_3, 1.22, realSolFor(1.22))] as never,
    marks: [],
    fills: [
      {
        client_id: 'o1',
        mint: MINT_A,
        side: 'buy',
        status: 'filled',
        reason: null,
        decided_slot: 105,
        slot: 106,
        quote_lamports: buySize.toString(),
        token_amount: buyTokens.toString(),
        fee_lamports: '625000',
        tx_fee_lamports: '105000',
        fee_fallback: false,
      },
    ],
    account: {
      cash_lamports: (10_000_000_000n - buyCost).toString(),
      positions: [{ mint: MINT_A, token_amount: buyTokens.toString(), cost_lamports: buyCost.toString() }],
    },
  });
  // Batch 7: price runs to +90% over birth -> above the 1.5x take profit.
  batches.push({
    type: 'batch',
    seq: 7,
    slot: 107,
    events: [tradeEvent(MINT_A, 107, true, USER_1, 1.9, realSolFor(1.9))] as never,
    marks: [],
    fills: [],
    account: {
      cash_lamports: (10_000_000_000n - buyCost).toString(),
      positions: [{ mint: MINT_A, token_amount: buyTokens.toString(), cost_lamports: buyCost.toString() }],
    },
  });
  for (const batch of batches) {
    state.applyBatch(batch);
    const orders = onBatch(state, batch);
    const wire = state.toOrders(orders); // throws OrderError on any violation
    console.log(JSON.stringify({ seq: batch.seq, orders: wire }));
  }
}

async function verify(): Promise<number> {
  const failures: string[] = [];
  const script = process.argv[1];
  let out1 = '';
  let out2 = '';
  try {
    out1 = execFileSync(process.execPath, [script, '--verify-seq'], { encoding: 'utf8' });
    out2 = execFileSync(process.execPath, [script, '--verify-seq'], { encoding: 'utf8' });
  } catch (e) {
    console.error(`FAIL: --verify-seq crashed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (out1 !== out2) failures.push('determinism: two --verify-seq runs differ');
  let lines: { seq: number; orders: { side: string; mint: string; quote_lamports?: string }[] }[] = [];
  try {
    lines = out1.trim().split('\n').map((l) => JSON.parse(l) as (typeof lines)[number]);
  } catch {
    failures.push('could not parse --verify-seq output as JSON lines');
  }
  const all = lines.flatMap((l) => l.orders.map((o) => ({ seq: l.seq, ...o })));
  const buyA = all.find((o) => o.side === 'buy' && o.mint === MINT_A);
  const expectedBuy = ((realSolFor(1.02 ** 10) * 100n) / 10000n).toString();
  if (buyA === undefined) failures.push('no buy fired for the momentum coin');
  else if (buyA.quote_lamports !== expectedBuy) {
    failures.push(`buy size wrong: ${buyA.quote_lamports}, expected ${expectedBuy} (1% of real reserves)`);
  }
  if (buyA !== undefined && buyA.seq !== 5) failures.push(`buy fired at seq ${buyA.seq}, expected 5`);
  if (all.some((o) => o.mint === MINT_B)) failures.push('dead coin was bought');
  const sellA = all.find((o) => o.side === 'sell' && o.mint === MINT_A);
  if (sellA === undefined) failures.push('no take-profit sell fired');
  else if (sellA.seq !== 7) failures.push(`sell fired at seq ${sellA.seq}, expected 7`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return 1;
  }
  console.error(
    'PASS: determinism, momentum buy (1% of real reserves at seq 5), dead coin skipped, take-profit sell (seq 7)',
  );
  return 0;
}

if (process.argv.includes('--verify-seq')) {
  verifySequence();
} else if (process.argv.includes('--verify')) {
  process.exit(await verify());
} else {
  await runBot({ onBatch, onDone });
}
