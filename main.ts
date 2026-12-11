// Pump.fun 6h Paper Sprint — a runner-hunting bot.
//
// Idea: almost every fresh pump.fun coin dies within minutes, and the
// round-trip fee is about 2.9%, so small scalps cannot win — the previous
// version banked +30% winners at a 41% win rate and still lost 0.52 SOL on
// the dev window (224 trades, -0.26 to -0.70 SOL on every stress window).
// The only way to beat the fee drag is to catch the rare big runners while
// trading far less often. So this version only buys the few coins where real
// money piles in explosively: at least 30 SOL of real reserves, at least 25
// buy trades from at least 20 distinct buyers, price at least 25% over
// birth, all within 600 slots of birth — then it holds for a 3x move. A
// trailing stop only arms once the trade is up 50% and then gives the runner
// room (25% below the peak); losers are still cut fast at -15%, and a trade
// that never takes off is closed after 7200 slots. At most 2 positions open
// at once, one fixed 0.05 SOL entry each, and never a second sell while one
// is already pending (the harness rejects the duplicate and it costs a fill).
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
const MIN_REAL_SOL_RESERVES = 30_000_000_000n; // 30 SOL of real reserves = explosive money in
const MOMENTUM_RATIO = 1.25; // price must be >= 25% above birth price
const MIN_BUY_TRADES = 25; // buy trades seen on the curve
const MIN_DISTINCT_BUYERS = 20; // distinct wallets buying
const MAX_BUY_AGE_SLOTS = 600; // only buy coins younger than this (~4 min)
const MAX_OPEN_POSITIONS = 2; // at most this many open at once
const TAKE_PROFIT = 3.0; // sell at 3x cost basis — bank the runner
const TRAIL_ARM_RATIO = 1.5; // trailing stop only arms once up 50%
const TRAILING_STOP = 0.75; // sell at 25% below the peak once armed
const STOP_LOSS = 0.85; // sell at -15% under cost basis
const MAX_HOLD_SLOTS = 7200; // exit a never-took-off trade after this many slots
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
  peakRatio: number; // highest price/cost seen — the trailing stop arms on this, not the current ratio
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
      const atPrice = curvePrice(state, mint);
      entries.set(mint, {
        mint,
        entrySlot: state.slot,
        peakPrice: atPrice,
        peakRatio: costPerToken > 0 ? atPrice / costPerToken : 0,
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
  // A sell already sent but not yet filled still counts: sending it again
  // only earns a rejected duplicate (insufficient_tokens), so skip it.
  // The old bot re-sent every pending sell each batch — that is where most
  // of its 200 rejected orders came from.
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSells.add(p.order.mint);
  }
  for (const [mint, entry] of entries) {
    if (pendingSells.has(mint)) continue;
    const pos = state.positions.get(mint);
    if (pos === undefined) continue;
    const price = curvePrice(state, mint);
    if (price <= 0 || entry.costPerToken <= 0) continue;
    if (price > entry.peakPrice) entry.peakPrice = price;
    const ratio = price / entry.costPerToken;
    if (ratio > entry.peakRatio) entry.peakRatio = ratio;
    const age = state.slot - entry.entrySlot;
    const takeProfit = ratio >= TAKE_PROFIT;
    const stopLoss = ratio <= STOP_LOSS;
    // The trailing stop only arms once the trade has been up 50% (measured
    // on the peak ratio, not the current one — by the time the price has
    // pulled back, the current ratio is already below the arm line). Before
    // that it would just chop a young runner, and after that it gives the
    // runner room (25% below the peak) instead of cutting it at the first dip.
    const trailing =
      entry.peakRatio >= TRAIL_ARM_RATIO && price <= entry.peakPrice * TRAILING_STOP && ratio > 1.0;
    // A trade that never takes off gets closed after the max hold; a runner
    // (up 50% or more) is never stale-exited — the trailing stop owns it.
    const stale = age >= MAX_HOLD_SLOTS && ratio < TRAIL_ARM_RATIO;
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
  // A rejected buy never fills, so the coin is free to retry while it is
  // still young and still meets the signal (a rejection costs nothing).
  for (const f of batch.fills) {
    if (f.status === 'rejected' && f.side === 'buy') {
      const w = watches.get(f.mint);
      if (w !== undefined) w.pendingBuy = false;
    }
  }
  syncEntries(state);
  watchEvents(state, batch);
  const sells = decideSells(state);
  const maxOpen = Math.min(MAX_OPEN_POSITIONS, state.hello.caps.max_open_positions);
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
const MINT_C = 'C'.repeat(44);
const MINT_D = 'D'.repeat(44);
// Twenty distinct buyers, E through X — none of them collides with a mint.
const USERS = ['E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X'].map((c) => c.repeat(44));
const USER_1 = USERS[0];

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
  // A, C, D each get 25 buys from 20 distinct wallets in their first 15
  // slots, with 35 SOL of real reserves and price +67% over birth — all
  // three clear the runner bars. B gets 15 buys from 10 wallets, 12 SOL of
  // real reserves, +29% — it fails the trade/buyer/reserve bars and is
  // never bought. Only 2 slots are open, so batch 13 (seq 13) buys A and C
  // (o1, o2) and D waits. Batch 14: the buys fill; A runs to 3.11x cost
  // (take-profit sell o4), C dumps to 0.72x cost (hard-stop sell o5).
  // Batch 15: the sells fill, the slots free up, and D buys (o3).
  // Batch 16: D fills and runs to 1.87x cost — armed for the trailing stop
  // but below the 3x take profit, so it holds. Batch 17: D pulls back to
  // 0.71x its peak, still above cost, so the trailing stop fires (o6).
  const state = new BotState(fakeHello());
  const batches: Batch[] = [];
  batches.push({
    type: 'batch',
    seq: 0,
    slot: 100,
    events: [
      createEvent(MINT_A, 100),
      createEvent(MINT_B, 100),
      createEvent(MINT_C, 100),
      createEvent(MINT_D, 100),
    ] as never,
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
  });
  // Buildup batches 1..13: A/C/D get two buys a batch through batch 12 and
  // one buy in batch 13 (25 buys, 20 distinct buyers each); B gets one buy
  // a batch from 10 wallets. Price for A/C/D rises to 1.67x birth by batch
  // 13; B to 1.29x.
  for (let i = 1; i <= 13; i++) {
    const events: Record<string, unknown>[] = [];
    const acdBuys = i <= 12 ? 2 : 1;
    for (let j = 0; j < acdBuys; j++) {
      const userIdx = (2 * (i - 1) + j) % 20;
      events.push(tradeEvent(MINT_A, 100 + i, true, USERS[userIdx], 1.02 ** (2 * i), 35_000_000_000n));
      events.push(tradeEvent(MINT_C, 100 + i, true, USERS[userIdx], 1.02 ** (2 * i), 35_000_000_000n));
      events.push(tradeEvent(MINT_D, 100 + i, true, USERS[userIdx], 1.02 ** (2 * i), 35_000_000_000n));
    }
    events.push(tradeEvent(MINT_B, 100 + i, true, USERS[(i - 1) % 10], 1.02 ** i, 12_000_000_000n));
    batches.push({
      type: 'batch',
      seq: i,
      slot: 100 + i,
      events: events as never,
      marks: [],
      fills: [],
      account: { cash_lamports: '10000000000', positions: [] },
    });
  }
  // Batch 14: the batch-13 buys (o1, o2) fill at the full 0.05 SOL — real
  // reserves are 35 SOL, so the 1% cap (0.35 SOL) does not bind. Cost per
  // token matches the 1.67x buy-time price, so the 5.2x / 1.2x moves below
  // read as 3.11x / 0.72x against cost.
  const buyCost = 50_000_000n + 275_760n;
  const buyTokensAC = 1_075_000_000_000n;
  const buyTokensD = 749_000_000_000n;
  const cashAfterBuys = 10_000_000_000n - 2n * buyCost;
  batches.push({
    type: 'batch',
    seq: 14,
    slot: 114,
    events: [
      tradeEvent(MINT_A, 114, true, USERS[0], 5.2, 35_000_000_000n),
      tradeEvent(MINT_C, 114, true, USERS[0], 1.2, 35_000_000_000n),
      tradeEvent(MINT_D, 114, true, USERS[0], 2.0, 35_000_000_000n),
    ] as never,
    marks: [],
    fills: [
      { client_id: 'o1', mint: MINT_A, side: 'buy', status: 'filled', reason: null, decided_slot: 113, slot: 114, quote_lamports: '50000000', token_amount: buyTokensAC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
      { client_id: 'o2', mint: MINT_C, side: 'buy', status: 'filled', reason: null, decided_slot: 113, slot: 114, quote_lamports: '50000000', token_amount: buyTokensAC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
    ],
    account: {
      cash_lamports: cashAfterBuys.toString(),
      positions: [
        { mint: MINT_A, token_amount: buyTokensAC.toString(), cost_lamports: buyCost.toString() },
        { mint: MINT_C, token_amount: buyTokensAC.toString(), cost_lamports: buyCost.toString() },
      ],
    },
  });
  // Batch 15: the A and C sells fill; D's 27th buy lands and the freed slot
  // lets D buy (o3) at 2.4x birth.
  batches.push({
    type: 'batch',
    seq: 15,
    slot: 115,
    events: [tradeEvent(MINT_D, 115, true, USERS[0], 2.4, 35_000_000_000n)] as never,
    marks: [],
    fills: [
      { client_id: 'o4', mint: MINT_A, side: 'sell', status: 'filled', reason: null, decided_slot: 114, slot: 115, quote_lamports: '155000000', token_amount: buyTokensAC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
      { client_id: 'o5', mint: MINT_C, side: 'sell', status: 'filled', reason: null, decided_slot: 114, slot: 115, quote_lamports: '36000000', token_amount: buyTokensAC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
    ],
    account: {
      cash_lamports: '10090448480',
      positions: [],
    },
  });
  // Batch 16: the D buy fills; D runs to 4.5x birth (1.87x its 2.4x cost) —
  // armed for the trailing stop but below the 3x take profit, so it holds.
  batches.push({
    type: 'batch',
    seq: 16,
    slot: 116,
    events: [tradeEvent(MINT_D, 116, true, USERS[0], 4.5, 35_000_000_000n)] as never,
    marks: [],
    fills: [
      { client_id: 'o3', mint: MINT_D, side: 'buy', status: 'filled', reason: null, decided_slot: 115, slot: 116, quote_lamports: '50000000', token_amount: buyTokensD.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
    ],
    account: {
      cash_lamports: '10040172720',
      positions: [{ mint: MINT_D, token_amount: buyTokensD.toString(), cost_lamports: buyCost.toString() }],
    },
  });
  // Batch 17: D pulls back to 3.2x — 0.71x its 4.5x peak, still above cost,
  // so the trailing stop fires.
  batches.push({
    type: 'batch',
    seq: 17,
    slot: 117,
    events: [tradeEvent(MINT_D, 117, false, USERS[0], 3.2, 35_000_000_000n)] as never,
    marks: [],
    fills: [],
    account: {
      cash_lamports: '10040172720',
      positions: [{ mint: MINT_D, token_amount: buyTokensD.toString(), cost_lamports: buyCost.toString() }],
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
  if (buyA === undefined) failures.push('no buy fired for the explosive coin A');
  else if (buyA.quote_lamports !== '50000000') {
    failures.push(`buy size wrong for A: ${buyA.quote_lamports}, expected 50000000 (full 0.05 SOL; 1% cap does not bind)`);
  } else if (buyA.seq !== 13) {
    failures.push(`buy for A fired at seq ${buyA.seq}, expected 13`);
  }
  const buyC = all.find((o) => o.side === 'buy' && o.mint === MINT_C);
  if (buyC === undefined) failures.push('no buy fired for the explosive coin C');
  else if (buyC.seq !== 13) failures.push(`buy for C fired at seq ${buyC.seq}, expected 13`);
  const buyD = all.find((o) => o.side === 'buy' && o.mint === MINT_D);
  if (buyD === undefined) failures.push('no buy fired for the explosive coin D');
  else if (buyD.quote_lamports !== '50000000') {
    failures.push(`buy size wrong for D: ${buyD.quote_lamports}, expected 50000000`);
  } else if (buyD.seq !== 15) {
    failures.push(`buy for D fired at seq ${buyD.seq}, expected 15 (after A and C exited)`);
  }
  if (all.some((o) => o.mint === MINT_B)) failures.push('mediocre coin was bought');
  const sellA = all.find((o) => o.side === 'sell' && o.mint === MINT_A);
  if (sellA === undefined) failures.push('no take-profit sell fired');
  else if (sellA.seq !== 14) failures.push(`take-profit sell fired at seq ${sellA.seq}, expected 14`);
  const sellC = all.find((o) => o.side === 'sell' && o.mint === MINT_C);
  if (sellC === undefined) failures.push('no stop-loss sell fired');
  else if (sellC.seq !== 14) failures.push(`stop-loss sell fired at seq ${sellC.seq}, expected 14`);
  const sellD = all.find((o) => o.side === 'sell' && o.mint === MINT_D);
  if (sellD === undefined) failures.push('no trailing-stop sell fired');
  else if (sellD.seq !== 17) failures.push(`trailing-stop sell fired at seq ${sellD.seq}, expected 17`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return 1;
  }
  console.error(
    'PASS: determinism, explosive buys A+C (0.05 SOL at seq 13), D buy at seq 15, mediocre coin skipped, take-profit sell (seq 14), stop-loss sell (seq 14), trailing-stop sell (seq 17)',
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
