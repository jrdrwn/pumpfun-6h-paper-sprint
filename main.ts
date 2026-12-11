// Pump.fun 6h Paper Sprint — a picky big-money bot.
//
// Idea: almost every fresh pump.fun coin dies within minutes, and chasing
// momentum after the crowd has already pumped it just buys the top — the
// first version of this bot did exactly that and lost 19% on the dev window
// (418 trades, 25% win rate, -1.65 to -1.86 SOL on every stress window).
// So this version only buys the rare coins where real money piles in fast:
// at least 12 SOL of real reserves, at least 10 buy trades from at least 10
// distinct buyers, all within 600 slots of birth. It then banks the move
// fast (take profit +30%, trailing stop -10%, hard stop -15%, max hold 3600
// slots) instead of waiting for a +50% that almost never comes. At most 3
// positions open at once, one fixed 0.05 SOL entry each, and never a second
// sell while one is already pending (the harness rejects the duplicate and
// it costs a fill).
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
const MIN_REAL_SOL_RESERVES = 12_000_000_000n; // 12 SOL of real reserves = real money in
const MOMENTUM_RATIO = 1.08; // price must be >= 8% above birth price
const MIN_BUY_TRADES = 10; // buy trades seen on the curve
const MIN_DISTINCT_BUYERS = 10; // distinct wallets buying
const MAX_BUY_AGE_SLOTS = 600; // only buy coins younger than this (~4 min)
const MAX_OPEN_POSITIONS = 3; // at most this many open at once
const TAKE_PROFIT = 1.3; // sell at +30% over cost basis
const TRAILING_STOP = 0.9; // sell at 10% below the peak since entry
const STOP_LOSS = 0.85; // sell at -15% under cost basis
const MAX_HOLD_SLOTS = 3600; // exit at market after this many slots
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
// Ten distinct buyers, E through N — none of them collides with a mint.
const USERS = ['E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N'].map((c) => c.repeat(44));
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
  // Three coins each get 10 buys from 10 distinct wallets in their first
  // 10 slots, with real reserves crossing 12 SOL — all three buys fire in
  // batch 10 (client_ids o1, o2, o3). MINT_B gets one sell and is never bought.
  // Batch 11: the three buys fill; A runs to +34% over cost (take-profit
  // sell o4), C drops to -16% under cost (stop-loss sell o5), D rises to
  // +8% over cost (no exit yet). Batch 12: the two sells fill; D runs to
  // +22% over cost (under the +30% take profit, no exit). Batch 13: D pulls
  // back to 0.90x its peak, still above cost, so the trailing stop fires (o6).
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
  for (let i = 1; i <= 10; i++) {
    batches.push({
      type: 'batch',
      seq: i,
      slot: 100 + i,
      events: [
        tradeEvent(MINT_A, 100 + i, true, USERS[i - 1], 1.05 ** (2 * i), realSolFor(1.05 ** (2 * i))),
        tradeEvent(MINT_C, 100 + i, true, USERS[i - 1], 1.04 ** (2 * i), realSolFor(1.04 ** (2 * i))),
        tradeEvent(MINT_D, 100 + i, true, USERS[i - 1], 1.045 ** (2 * i), realSolFor(1.045 ** (2 * i))),
        ...(i === 1 ? [tradeEvent(MINT_B, 101, false, USER_1, 0.95, 100_000_000n)] : []),
      ] as never,
      marks: [],
      fills: [],
      account: { cash_lamports: '10000000000', positions: [] },
    });
  }
  // Batch 11: the batch-10 buys (o1, o2, o3) fill at the full 0.05 SOL —
  // real reserves are 14–19 SOL, so the 1% cap (0.14–0.19 SOL) does not bind.
  const buyCost = 50_000_000n + 275_760n;
  const buyTokensA = 674_000_000_000n;
  const buyTokensC = 816_000_000_000n;
  const buyTokensD = 741_000_000_000n;
  const cashAfterBuys = 10_000_000_000n - 3n * buyCost;
  batches.push({
    type: 'batch',
    seq: 11,
    slot: 111,
    events: [
      tradeEvent(MINT_A, 111, true, USERS[0], 3.58, realSolFor(3.58)),
      tradeEvent(MINT_C, 111, true, USERS[0], 1.84, realSolFor(1.84)),
      tradeEvent(MINT_D, 111, true, USERS[0], 2.61, realSolFor(2.61)),
    ] as never,
    marks: [],
    fills: [
      { client_id: 'o1', mint: MINT_A, side: 'buy', status: 'filled', reason: null, decided_slot: 110, slot: 111, quote_lamports: '50000000', token_amount: buyTokensA.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
      { client_id: 'o2', mint: MINT_C, side: 'buy', status: 'filled', reason: null, decided_slot: 110, slot: 111, quote_lamports: '50000000', token_amount: buyTokensC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
      { client_id: 'o3', mint: MINT_D, side: 'buy', status: 'filled', reason: null, decided_slot: 110, slot: 111, quote_lamports: '50000000', token_amount: buyTokensD.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
    ],
    account: {
      cash_lamports: cashAfterBuys.toString(),
      positions: [
        { mint: MINT_A, token_amount: buyTokensA.toString(), cost_lamports: buyCost.toString() },
        { mint: MINT_C, token_amount: buyTokensC.toString(), cost_lamports: buyCost.toString() },
        { mint: MINT_D, token_amount: buyTokensD.toString(), cost_lamports: buyCost.toString() },
      ],
    },
  });
  // Batch 12: the A and C sells fill; D runs to 2.96x birth (+22% over its
  // ~2.43x cost) — under the +30% take profit, so no exit yet.
  batches.push({
    type: 'batch',
    seq: 12,
    slot: 112,
    events: [tradeEvent(MINT_D, 112, true, USERS[0], 2.96, realSolFor(2.96))] as never,
    marks: [],
    fills: [
      { client_id: 'o4', mint: MINT_A, side: 'sell', status: 'filled', reason: null, decided_slot: 111, slot: 112, quote_lamports: '66500000', token_amount: buyTokensA.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
      { client_id: 'o5', mint: MINT_C, side: 'sell', status: 'filled', reason: null, decided_slot: 111, slot: 112, quote_lamports: '41400000', token_amount: buyTokensC.toString(), fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false },
    ],
    account: {
      cash_lamports: '9957000000',
      positions: [{ mint: MINT_D, token_amount: buyTokensD.toString(), cost_lamports: buyCost.toString() }],
    },
  });
  // Batch 13: D pulls back to 2.60x — 0.90x its 2.96x peak, still above cost,
  // so the trailing stop fires.
  batches.push({
    type: 'batch',
    seq: 13,
    slot: 113,
    events: [tradeEvent(MINT_D, 113, false, USERS[0], 2.6, realSolFor(2.6))] as never,
    marks: [],
    fills: [],
    account: {
      cash_lamports: '9957000000',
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
  for (const mint of [MINT_A, MINT_C, MINT_D]) {
    const buy = all.find((o) => o.side === 'buy' && o.mint === mint);
    if (buy === undefined) failures.push(`no buy fired for ${mint.slice(0, 4)}`);
    else if (buy.quote_lamports !== '50000000') {
      failures.push(`buy size wrong for ${mint.slice(0, 4)}: ${buy.quote_lamports}, expected 50000000 (full 0.05 SOL; 1% cap does not bind)`);
    } else if (buy.seq !== 10) {
      failures.push(`buy for ${mint.slice(0, 4)} fired at seq ${buy.seq}, expected 10`);
    }
  }
  if (all.some((o) => o.mint === MINT_B)) failures.push('dead coin was bought');
  const sellA = all.find((o) => o.side === 'sell' && o.mint === MINT_A);
  if (sellA === undefined) failures.push('no take-profit sell fired');
  else if (sellA.seq !== 11) failures.push(`take-profit sell fired at seq ${sellA.seq}, expected 11`);
  const sellC = all.find((o) => o.side === 'sell' && o.mint === MINT_C);
  if (sellC === undefined) failures.push('no stop-loss sell fired');
  else if (sellC.seq !== 11) failures.push(`stop-loss sell fired at seq ${sellC.seq}, expected 11`);
  const sellD = all.find((o) => o.side === 'sell' && o.mint === MINT_D);
  if (sellD === undefined) failures.push('no trailing-stop sell fired');
  else if (sellD.seq !== 13) failures.push(`trailing-stop sell fired at seq ${sellD.seq}, expected 13`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return 1;
  }
  console.error(
    'PASS: determinism, big-money buys x3 (0.05 SOL at seq 10), dead coin skipped, take-profit sell (seq 11), stop-loss sell (seq 11), trailing-stop sell (seq 13)',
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
