// Lot engine tests: ordering, HIFO/FIFO, transfers with fees, reward basis, long/short term.
import { loadAppHelpers } from '../lib/app-helpers.mjs';

const H = loadAppHelpers(['buildLots','isLongTerm','lotMethodFor','compareTx','migrateTxTimestamps',
  'txWalletDeltas','toSatsInt','backfillRewardUsd','harvestLots','harvestCsv','harvestSummaryAll','harvestSummaryCsv',
  'lotMethodHistoryOf','appendLotMethodHistory','lotMethodAt','lotMethodSince',
  'needsLotRecord','lotRecordFor','lotRecordsFor','compareLotRecord','latestLotRecord','withLotRecord','isLotRecordTimely','lotRecordAudit','lotRecordsCsv',
  'txLoggedAt','txLoggedLag','form8949Report','form8949Csv','F8949_COLUMNS']);

let pass = 0, fail = 0;
const eq = (actual, expected, name) => {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a === b) pass++; else { fail++; console.error(`FAIL ${name}\n  expected ${b}\n  actual   ${a}`); }
};
const ok = (c, name) => eq(!!c, true, name);
const near = (a, b, name, eps = 1e-6) => ok(Math.abs(a - b) < eps, `${name} (got ${a}, want ${b})`);

let n = 0;
const T = (iso, o) => ({ id: 'x' + (++n), date: iso.slice(0, 10), datetimeUtc: iso, sequence: 1, wallet: '', wallet2: '',
  amount: '', price: '', fee: '', totalUsd: '', notes: '', txhash: '', excludeStats: false, ...o });
const buy = (iso, wallet, amount, usd, o = {}) => T(iso, { type: 'Buy', wallet, amount, totalUsd: String(usd), price: String(usd / amount), ...o });
const sell = (iso, wallet, amount, usd, o = {}) => T(iso, { type: 'Sell', wallet, amount, totalUsd: String(usd), price: String(usd / amount), ...o });
const xfer = (iso, from, to, amount, fee, o = {}) => T(iso, { type: 'Transfer', wallet: from, wallet2: to, amount, fee, ...o });
const reward = (iso, wallet, amount, o = {}) => T(iso, { type: 'Reward', wallet, amount, ...o });
const sats = b => Math.round(b * 1e8);
const lotsIn = (r, w) => r.lots.filter(l => l.wallet === w).sort((a, b) => a.order - b.order);

// ── purchase basis: USD spent plus USD fee ───────────────────────────────────
{
  const r = H.buildLots([buy('2024-01-01T10:00:00.000Z', 'A', '1', 40000, { fee: '25' })]);
  eq(r.lots.length, 1, 'one lot per buy');
  eq(r.lots[0].basisUsd, 40025, 'purchase basis = USD spent + USD fee');
  eq([r.lots[0].sats, r.lots[0].type, r.lots[0].platform, r.lots[0].estimated], [1e8, 'Buy', 'A', false], 'buy lot fields');
}

// ── reward basis ─────────────────────────────────────────────────────────────
{
  const prices = { '2024-02-01': 40000 };
  const withValue = reward('2024-02-01T09:00:00.000Z', 'A', '0.001', { usdValueAtReceipt: '12.34', usdValueSource: 'manual' });
  const backfilled = reward('2024-02-01T09:01:00.000Z', 'A', '0.001', { usdValueAtReceipt: '40.000000', usdValueSource: 'estimated_backfill' });
  const missing = reward('2024-02-01T09:02:00.000Z', 'A', '0.001');
  const noPrice = reward('2024-03-01T09:00:00.000Z', 'A', '0.001');
  const r = H.buildLots([withValue, backfilled, missing, noPrice], { prices });
  const [a, b, c, d] = lotsIn(r, 'A');
  eq([a.basisUsd, a.estimated], [12.34, false], 'reward basis comes from usdValueAtReceipt, not the market price');
  eq([b.basisUsd, b.estimated], [40, true], 'a backfilled value is used but flagged estimated');
  eq([c.basisUsd, c.estimated], [40, true], 'missing value falls back to the daily close and is flagged estimated');
  eq([d.basisUsd, d.estimated, d.noBasis], [0, true, true], 'no value and no price: kept, flagged estimated and no-basis');
  eq(a.rewardCategory, 'cash_back', 'reward lots carry a category');
}

// ── same-minute ordering: a sale before a rebuy uses the old lots ────────────
{
  const old = buy('2024-01-01T12:00:00.000Z', 'A', '1', 20000);
  const minute = '2024-06-01T15:30:00.000Z';
  const theSale = sell(minute, 'A', '1', 50000, { sequence: 1 });
  const theRebuy = buy(minute, 'A', '1', 60000, { sequence: 2 });
  // Array order deliberately puts the rebuy first: sequence, not position, must decide
  const r = H.buildLots([old, theRebuy, theSale]);
  const sold = r.disposals.filter(d => d.kind === 'sell');
  eq(sold.length, 1, 'one sale');
  near(sold[0].basisUsd, 20000, 'the sale consumed the OLD lot (HIFO would have taken the rebuy had it come first)');
  eq(lotsIn(r, 'A').map(l => l.basisUsd), [60000], 'only the rebuy lot remains');
  // and with the sequences swapped the rebuy IS available to the sale
  const r2 = H.buildLots([old, { ...theRebuy, sequence: 1 }, { ...theSale, sequence: 2 }]);
  near(r2.disposals.find(d => d.kind === 'sell').basisUsd, 60000, 'swap the sequence and HIFO takes the rebuy lot');
  eq(r.warnings, [], 'no shortfall warnings');
}

// ── HIFO vs FIFO ─────────────────────────────────────────────────────────────
{
  const txs = [
    buy('2023-01-01T00:00:00.000Z', 'A', '1', 10000),
    buy('2023-02-01T00:00:00.000Z', 'A', '1', 30000),
    buy('2023-03-01T00:00:00.000Z', 'A', '1', 20000),
    sell('2024-06-01T00:00:00.000Z', 'A', '1.5', 45000),
  ];
  const hifo = H.buildLots(txs);
  eq(hifo.disposals.map(d => [d.sats, Math.round(d.basisUsd)]), [[1e8, 30000], [0.5e8, 10000]], 'HIFO sells the $30k lot then half the $20k lot');
  eq(lotsIn(hifo, 'A').map(l => [l.sats, Math.round(l.basisUsd)]), [[1e8, 10000], [0.5e8, 10000]], 'HIFO remainder');
  const fifo = H.buildLots(txs, { methodFor: () => 'FIFO' });
  eq(fifo.disposals.map(d => [d.sats, Math.round(d.basisUsd)]), [[1e8, 10000], [0.5e8, 15000]], 'FIFO sells oldest first');
  near(hifo.disposals.reduce((n, d) => n + d.proceedsUsd, 0), 45000, 'proceeds are fully allocated');
  eq(H.lotMethodFor([{ name: 'A', lotMethod: 'FIFO' }, { name: 'B' }], 'A'), 'FIFO', 'per-wallet method setting');
  eq(H.lotMethodFor([{ name: 'A', lotMethod: 'FIFO' }, { name: 'B' }], 'B'), 'HIFO', 'defaults to HIFO');
  eq(H.lotMethodFor([{ name: 'A', lotMethod: 'LIFO' }], 'A'), 'HIFO', 'an unknown method falls back to HIFO');
  // methods are per wallet
  const mixed = H.buildLots([
    buy('2023-01-01T00:00:00.000Z', 'A', '1', 10000), buy('2023-02-01T00:00:00.000Z', 'A', '1', 30000),
    buy('2023-01-01T00:00:00.000Z', 'B', '1', 10000), buy('2023-02-01T00:00:00.000Z', 'B', '1', 30000),
    sell('2024-01-01T00:00:00.000Z', 'A', '1', 1), sell('2024-01-01T00:00:00.000Z', 'B', '1', 1, { sequence: 2 }),
  ], { methodFor: w => w === 'B' ? 'FIFO' : 'HIFO' });
  eq(mixed.disposals.map(d => [d.wallet, Math.round(d.basisUsd)]), [['A', 30000], ['B', 10000]], 'each wallet applies its own method');
}

// ── HIFO across a transfer with a fee ────────────────────────────────────────
{
  const L1 = buy('2023-01-01T00:00:00.000Z', 'A', '1', 10000, { platform: 'x' });
  const L2 = buy('2023-02-01T00:00:00.000Z', 'A', '1', 30000);
  const L3 = buy('2023-03-01T00:00:00.000Z', 'A', '0.5', 10000);          // $20k/BTC
  const move = xfer('2024-01-01T00:00:00.000Z', 'A', 'B', '1.2', '0.001');
  const r = H.buildLots([L1, L2, L3, move]);
  const a = lotsIn(r, 'A'), b = lotsIn(r, 'B');
  // HIFO ranking: L2 ($30k), L3 ($20k), L1 ($10k). 1.2 moves = all of L2 + 0.2 of L3; the fee burns the next 0.001 of L3.
  eq(b.map(l => [l.sats, l.acquiredAt, Math.round(l.basisUsd * 1e6) / 1e6, l.platform]),
    [[1e8, Date.parse('2023-02-01T00:00:00.000Z'), 30000, 'A'], [0.2e8, Date.parse('2023-03-01T00:00:00.000Z'), 4000, 'A']],
    'moved lots keep their acquisition datetime, basis and original platform');
  eq(a.map(l => [l.sats, Math.round(l.basisUsd * 1e6) / 1e6]), [[1e8, 10000], [sats(0.5) - sats(0.2) - sats(0.001), 5980]],
    'the sender keeps L1 whole and loses the moved sats AND the fee from L3');
  near(r.disposals.filter(d => d.kind === 'fee').reduce((n, d) => n + d.sats, 0), sats(0.001), 'the fee burned exactly 0.001 BTC', 0.5);
  // the engine and the balance rules agree
  const bal = {};
  for (const tx of [L1, L2, L3, move]) for (const [w, d] of H.txWalletDeltas(tx, H.toSatsInt)) bal[w] = (bal[w] || 0) + d;
  eq(r.balancesSats, bal, 'per-wallet balances match txWalletDeltas');
  // a later HIFO sale in B takes the $30k lot it received
  const r2 = H.buildLots([L1, L2, L3, move, sell('2024-03-01T00:00:00.000Z', 'B', '0.5', 40000)]);
  near(r2.disposals.find(d => d.kind === 'sell').basisUsd, 15000, 'HIFO in the receiving wallet uses the transferred lot and its original basis');
  eq(r2.disposals.find(d => d.kind === 'sell').longTerm, true, 'and the transferred lot keeps its acquisition date for long/short term');
  // transfer to no-one: coins leave, no gain
  const out = H.buildLots([buy('2023-01-01T00:00:00.000Z', 'A', '1', 10000), xfer('2023-06-01T00:00:00.000Z', 'A', '', '0.4', '0.001')]);
  eq(out.balancesSats, { A: sats(0.6) - sats(0.001) }, 'an outflow removes amount + fee');
  eq(out.disposals.filter(d => d.kind === 'out').length, 1, 'outflow is recorded, not as a sale');
  // inflow from outside: unknown basis
  const inn = H.buildLots([xfer('2023-06-01T00:00:00.000Z', '', 'B', '0.3', '')]);
  eq([inn.lots[0].noBasis, inn.lots[0].estimated, inn.balancesSats], [true, true, { B: sats(0.3) }], 'inflow from outside is a no-basis lot');
}

// ── shortfalls, adjustments, exclusions ──────────────────────────────────────
{
  const r = H.buildLots([buy('2023-01-01T00:00:00.000Z', 'A', '0.1', 1000), sell('2023-02-01T00:00:00.000Z', 'A', '0.3', 5000)]);
  eq(r.warnings.map(w => [w.wallet, w.shortfallSats]), [['A', sats(0.2)]], 'overselling is reported, not hidden');
  const adj = H.buildLots([reward('2023-01-01T00:00:00.000Z', 'A', '0.00000010', { usdValueAtReceipt: '1' }),
    reward('2023-01-02T00:00:00.000Z', 'A', '-0.00000001', { excludeStats: true })]);
  eq(adj.balancesSats, { A: 9 }, 'a negative reward correction removes sats from the lots');
  const ex = H.buildLots([buy('2023-01-01T00:00:00.000Z', 'A', '1', 10000, { excludeStats: true })]);
  eq([ex.lots[0].noBasis, ex.lots[0].basisUsd, ex.balancesSats], [true, 0, { A: 1e8 }], 'an excluded buy counts toward BTC but carries no basis');
}

// ── long term vs short term: more than one year ──────────────────────────────
{
  const acq = Date.parse('2023-03-10T08:00:00.000Z');
  ok(!H.isLongTerm(acq, Date.parse('2024-03-10T08:00:00.000Z')), 'exactly one year is still short term');
  ok(H.isLongTerm(acq, Date.parse('2024-03-10T08:00:00.001Z')), 'one millisecond past a year is long term');
  ok(!H.isLongTerm(acq, Date.parse('2023-12-31T00:00:00.000Z')), 'under a year is short term');
  ok(!H.isLongTerm(Date.parse('2024-02-29T00:00:00.000Z'), Date.parse('2025-02-28T23:59:59.000Z')), 'a leap-day acquisition rolls to 1 March');
}

// ── harvest view ─────────────────────────────────────────────────────────────
{
  const NOW = Date.parse('2026-11-13T00:00:00.000Z');
  const txs = [
    buy('2023-01-10T10:00:00.000Z', 'Bitkey', '1', 70000),                                   // $70k/BTC, long term
    buy('2026-05-01T10:00:00.000Z', 'Bitkey', '0.5', 40000),                                 // $80k/BTC, short term
    reward('2026-06-01T10:00:00.000Z', 'Bitkey', '0.001', { usdValueAtReceipt: '90', usdValueSource: 'estimated_backfill' }),  // $90k/BTC, estimated
    buy('2026-07-01T10:00:00.000Z', 'Bitkey', '1', 60000),                                   // exactly the price: not a loss
    buy('2026-07-02T10:00:00.000Z', 'Bitkey', '1', 30000),                                   // below the price
    buy('2026-08-01T10:00:00.000Z', 'Bitkey', '3', 900000, { excludeStats: true }),          // no basis: never listed
    buy('2024-01-01T10:00:00.000Z', 'Cold', '0.25', 20000),                                  // $80k/BTC, moves to Bitkey
    buy('2025-01-01T10:00:00.000Z', 'Cold', '1', 500000),                                    // other wallet, stays
    xfer('2024-02-01T10:00:00.000Z', 'Cold', 'Bitkey', '0.25', '', { sequence: 1 }),
  ];
  // HIFO in Cold would move the $500k lot, so make Cold FIFO to move the $80k one
  const built = H.buildLots(txs, { methodFor: w => w === 'Cold' ? 'FIFO' : 'HIFO' });
  const { rows, summary } = H.harvestLots(built.lots, { wallet: 'Bitkey', price: 60000, nowMs: NOW });
  eq(rows.map(r => r.basisPerBtc), [90000, 80000, 80000, 70000], 'sorted by cost per BTC, highest first; the lot AT the price and below it are left out');
  eq(rows.map(r => r.type), ['Reward', 'Buy', 'Buy', 'Buy'], 'lot type');
  eq(rows[1].platform, 'Cold', 'a transferred lot keeps its original platform');
  eq(rows[1].acquiredAt < rows[2].acquiredAt, true, 'equal cost: older lot first');
  eq(rows.map(r => r.longTerm), [false, true, false, true], 'LT/ST from the acquisition datetime (the transferred lot stays long term)');
  eq(rows.map(r => r.estimated), [true, false, false, false], 'estimated flag carries through');
  eq(rows.map(r => r.sats), [100000, 25000000, 50000000, 100000000], 'sats');
  eq(rows.map(r => r.runningSats), [100000, 25100000, 75100000, 175100000], 'running BTC total, in sats');
  eq(rows.map(r => Math.round(r.lossUsd * 100) / 100), [30, 5000, 10000, 10000], 'est. loss at the price');
  eq(summary, {
    lotCount: 4, totalSats: 175100000, totalBtc: 1.751, totalBasisUsd: 130090, totalLossUsd: 25030,
    longTerm: { lots: 2, sats: 125000000, lossUsd: 15000 }, shortTerm: { lots: 2, sats: 50100000, lossUsd: 10030 }, estimatedLots: 1,
  }, 'summary: lot count, BTC/sats, basis, loss split LT/ST');
  eq(H.harvestLots(built.lots, { wallet: 'Bitkey', price: 50000, nowMs: NOW }).summary.lotCount, 5, 'a lower price lists more lots (the no-basis lot still never appears)');
  eq(H.harvestLots(built.lots, { wallet: 'Bitkey', price: 0, nowMs: NOW }).rows, [], 'no price, no list');
  eq(H.harvestLots(built.lots, { wallet: 'Nowhere', price: 60000, nowMs: NOW }).summary.lotCount, 0, 'an empty wallet lists nothing');
  eq(H.harvestLots(built.lots, { wallet: 'Bitkey', price: 60000, nowMs: Date.parse('2024-01-10T10:00:00.000Z') }).rows.find(r => r.sats === 1e8 && r.basisPerBtc === 70000).longTerm, false,
    'long/short term is judged as of "now"');

  // CSV
  const csv = H.harvestCsv(rows, { wallet: 'Bitkey', price: 60000, generatedAtMs: NOW }).split('\r\n');
  eq(csv[0], '"Wallet: Bitkey","BTC price (USD): 60000.00","Generated (UTC): 2026-11-13 00:00:00"', 'header line: wallet, price, generated-at (UTC)');
  eq(csv[1].split('","').length, 11, 'column header row has the 11 columns');
  eq(csv.length, 2 + rows.length, 'one row per lot');
  eq(csv[2], '"2026-06-01 10:00:00","Bitkey","Reward","0.00100000","100000","90000.00","90.00","30.00","ST","0.00100000","yes"', 'a row: UTC acquired time, platform, type, BTC, sats, basis/BTC, basis, loss, term, running BTC, estimated');
  const evil = H.harvestCsv([{ ...rows[0], platform: '=HYPERLINK("x")' }], { wallet: 'Bitkey', price: 60000, generatedAtMs: NOW }).split('\r\n')[2];
  ok(evil.includes(`,"'=HYPERLINK(""x"")",`), 'a formula-looking platform name is neutralised in the CSV');
}

// ── total summary across wallets ─────────────────────────────────────────────
{
  const NOW2 = Date.parse('2026-11-13T00:00:00.000Z');
  const txs = [
    buy('2023-01-10T10:00:00.000Z', 'Bitkey', '1', 70000),       // $70k, long term, under water at 60k
    buy('2026-05-01T10:00:00.000Z', 'Bitkey', '0.5', 40000),     // $80k, short term
    buy('2026-07-02T10:00:00.000Z', 'Bitkey', '1', 30000),       // $30k: above water
    buy('2026-03-01T10:00:00.000Z', 'Gemini', '0.25', 20000),    // $80k, short term
    buy('2022-01-01T10:00:00.000Z', 'Strike', '1', 90000),       // $90k, long term
    buy('2026-08-01T10:00:00.000Z', 'Strike', '2', 900000, { excludeStats: true }),  // no basis
    buy('2024-01-01T10:00:00.000Z', 'Empty', '1', 80000),
    sell('2024-02-01T10:00:00.000Z', 'Empty', '1', 50000),       // empties the wallet
  ];
  const built = H.buildLots(txs, {});
  const sum = H.harvestSummaryAll(built.lots, { price: 60000, nowMs: NOW2, methodFor: () => 'HIFO' });
  eq(sum.wallets.map(w => w.wallet).sort(), ['Bitkey', 'Gemini', 'Strike'], 'only wallets that hold BTC are listed');
  eq(sum.wallets.map(w => w.wallet), ['Strike', 'Bitkey', 'Gemini'], 'biggest estimated loss first');
  // every wallet row equals what the single-wallet view reports for the same wallet
  for(const w of sum.wallets) {
    const one = H.harvestLots(built.lots, { wallet: w.wallet, price: 60000, nowMs: NOW2 }).summary;
    eq([w.lotCount, w.totalSats, w.totalBasisUsd, w.totalLossUsd, w.ltLossUsd, w.stLossUsd],
       [one.lotCount, one.totalSats, one.totalBasisUsd, one.totalLossUsd, one.longTerm.lossUsd, one.shortTerm.lossUsd], 'summary row matches the single-wallet harvest: ' + w.wallet);
  }
  const strike = sum.wallets.find(w => w.wallet === 'Strike');
  eq([strike.heldSats, strike.noBasisSats], [300000000, 200000000], 'held BTC includes the no-basis lot, and reports it separately');
  eq(strike.lotCount, 1, 'the no-basis lot is never counted as under water');
  eq(sum.total, {
    heldSats: 100000000 + 50000000 + 100000000 + 25000000 + 300000000, noBasisSats: 200000000,
    lotCount: 4, totalSats: 100000000 + 50000000 + 25000000 + 100000000,
    totalBasisUsd: 90000 + 70000 + 40000 + 20000, totalLossUsd: 30000 + 10000 + 10000 + 5000,
    ltLossUsd: 30000 + 10000, stLossUsd: 10000 + 5000,
    ltSats: 200000000, stSats: 75000000, estimatedLots: 0,
  }, 'total row: sums of the wallet rows (held, lots, BTC, basis, loss, LT/ST split)');
  eq(sum.total.ltLossUsd + sum.total.stLossUsd, sum.total.totalLossUsd, 'LT + ST loss equals the total loss');
  eq(H.harvestSummaryAll(built.lots, { price: 0, nowMs: NOW2 }).total.lotCount, 0, 'no price: nothing under water');
  eq(H.harvestSummaryAll([], { price: 60000, nowMs: NOW2 }).wallets, [], 'no lots: no wallets');
  eq(H.harvestSummaryAll([], { price: 60000, nowMs: NOW2 }).total.lotCount, 0, 'no lots: empty total');
  // the total row foots to the displayed wallet rows even when each rounds to a different cent
  const odd = H.buildLots([buy('2026-01-01T10:00:00.000Z', 'A', '0.00000003', 0.01), buy('2026-01-01T10:00:00.000Z', 'B', '0.00000003', 0.01),
    buy('2026-01-01T10:00:00.000Z', 'C', '0.00000003', 0.01)], {});
  const oddSum = H.harvestSummaryAll(odd.lots, { price: 1000, nowMs: NOW2 });
  near(oddSum.wallets.reduce((n, w) => n + w.totalLossUsd, 0), oddSum.total.totalLossUsd, 'total foots to the sum of the displayed wallet rows', 0.0051);

  // CSV
  const method = w => w === 'Bitkey' ? 'FIFO' : 'HIFO';
  const csv = H.harvestSummaryCsv(H.harvestSummaryAll(built.lots, { price: 60000, nowMs: NOW2, methodFor: method }), { price: 60000, generatedAtMs: NOW2 }).split('\r\n');
  eq(csv[0], '"Wallets: all","BTC price (USD): 60000.00","Generated (UTC): 2026-11-13 00:00:00"', 'summary CSV header line: scope, price, generated-at (UTC)');
  eq(csv[1].split('","').length, 11, 'summary CSV has the 11 columns');
  eq(csv.length, 2 + 3 + 1, 'one row per wallet plus the total row');
  eq(csv[csv.length - 1].startsWith('"Total"'), true, 'last row is the total');
  ok(csv.some(l => l.startsWith('"Bitkey","FIFO"')), 'each row carries its wallet disposal method');
  const evil = H.harvestSummaryCsv({ wallets: [{ ...sum.wallets[0], wallet: '=SUM(A1)' }], total: sum.total }, { price: 60000, generatedAtMs: NOW2 }).split('\r\n')[2];
  ok(evil.startsWith(`"'=SUM(A1)"`), 'a formula-looking wallet name is neutralised in the summary CSV');
}

// ── lot-method history: the dated standing order ────────────────────────────
{
  const D = s => Date.parse(s);
  eq(H.lotMethodSince({ name: 'A' }), null, 'no history: no "since" date');
  eq(H.lotMethodSince({ name: 'A', lotMethod: 'HIFO', lotMethodHistory: 'junk' }), null, 'a non-array history is ignored');
  const h1 = H.appendLotMethodHistory(undefined, 'HIFO', 'created', D('2025-01-05T10:00:00Z'));
  eq(h1, [{ method: 'HIFO', from: '2025-01-05T10:00:00.000Z', source: 'created' }], 'append to nothing starts a history');
  const h2 = H.appendLotMethodHistory(h1, 'FIFO', 'changed', D('2025-06-01T10:00:00Z'));
  eq(h1.length, 1, 'append never mutates the earlier history');
  const h3 = H.appendLotMethodHistory(h2, 'HIFO', 'changed', D('2026-02-01T10:00:00Z'));
  const w = { name: 'A', lotMethod: 'HIFO', lotMethodHistory: h3 };
  eq(H.lotMethodSince(w), D('2026-02-01T10:00:00Z'), '"since" is the start of the current unbroken run');
  eq(H.lotMethodAt(w, D('2025-01-01T00:00:00Z')), null, 'before the first entry, nothing is on record');
  eq(H.lotMethodAt(w, D('2025-03-01T00:00:00Z')), 'HIFO', 'method at a moment: the last entry at or before it');
  eq(H.lotMethodAt(w, D('2025-06-01T10:00:00Z')), 'FIFO', 'an entry is in force from its own instant');
  eq(H.lotMethodAt(w, D('2026-11-12T00:00:00Z')), 'HIFO', 'method at a recent moment');
  const confirmed = { ...w, lotMethodHistory: H.appendLotMethodHistory(h3, 'HIFO', 'confirmed', D('2026-11-14T10:00:00Z')) };
  eq(H.lotMethodSince(confirmed), D('2026-02-01T10:00:00Z'), 'a later confirmation of the same method keeps the earlier "since"');
  eq(H.lotMethodSince({ ...w, lotMethod: 'FIFO' }), null, 'a method changed without a record has no "since" date');
  eq(H.lotMethodSince({ name: 'A', lotMethodHistory: h1 }), D('2025-01-05T10:00:00Z'), 'a wallet with no lotMethod is HIFO by default');
  const shuffled = { name: 'A', lotMethod: 'HIFO', lotMethodHistory: [h3[2], { method: 'LIFO', from: '2025-02-01T00:00:00Z' }, h3[0], h3[1], { method: 'HIFO', from: 'bad' }] };
  eq(H.lotMethodHistoryOf(shuffled).map(e => e.method), ['HIFO', 'FIFO', 'HIFO'], 'history is read in time order, invalid entries dropped');
}

// ── disposals name their source lot; internal transfers record 'move' ───────
{
  const b1 = buy('2025-01-01T10:00:00.000Z', 'Bitkey', '0.5', 50000);   // $100k/BTC
  const b2 = buy('2025-02-01T10:00:00.000Z', 'Bitkey', '0.5', 30000);   // $60k/BTC
  const t = xfer('2026-11-12T15:00:00.000Z', 'Bitkey', 'Cash App', '0.3', '0.00000890');
  const s = sell('2026-11-12T15:05:00.000Z', 'Cash App', '0.3', 20700);
  const r = H.buildLots([b1, b2, t, s]);
  const moves = r.disposals.filter(d => d.kind === 'move');
  eq(moves.map(d => [d.txId, d.wallet, d.sats, d.originTxId, d.lotType, d.platform]), [[t.id, 'Bitkey', sats(0.3), b1.id, 'Buy', 'Bitkey']],
    'an internal transfer records which lot it moved (HIFO: the $100k lot), with its origin');
  ok(r.disposals.filter(d => d.kind === 'fee').every(d => d.originTxId === b1.id), 'the fee comes from the next lot in the same ranking');
  eq(r.disposals.filter(d => d.kind === 'sell').map(d => d.originTxId), [b1.id], 'the sale in the receiving wallet names the original buy');
  eq(lotsIn(r, 'Bitkey').reduce((n, l) => n + l.sats, 0) + lotsIn(r, 'Cash App').reduce((n, l) => n + l.sats, 0), sats(1 - 0.3 - 0.0000089),
    'recording moves changes no lot');

  // the record for the transfer
  const methodFor = () => 'HIFO';
  const rec = H.lotRecordFor([b1, b2, t, s], t.id, { methodFor, recordedAtMs: Date.parse('2026-11-12T15:01:00Z'), priceUsd: 68808.694 });
  eq([rec.v, rec.source, rec.wallet, rec.method, rec.txAt, rec.recordedAt, rec.priceUsd],
    [1, 'save', 'Bitkey', 'HIFO', '2026-11-12T15:00:00.000Z', '2026-11-12T15:01:00.000Z', 68808.69], 'record header');
  eq(rec.lots.map(l => [l.k, l.o, l.s]), [['move', b1.id, sats(0.3)], ['fee', b1.id, 890]], 'record lots: what moved and what paid the fee');
  near(rec.lots[0].b, 30000, 'moved basis carried in the record');
  eq(rec.lots[0].lt, true, 'term judged at the transfer: held more than a year');
  eq('shortSats' in rec, false, 'no shortfall when the wallet held enough');
  const recSell = H.lotRecordFor([b1, b2, t, s], s.id, { methodFor });
  eq([recSell.wallet, recSell.priceUsd, recSell.lots.map(l => [l.k, l.o, l.s])], ['Cash App', 69000, [['sell', b1.id, sats(0.3)]]], 'a sale record uses its own price');

  // FIFO picks the older lot instead
  const fifo = H.lotRecordFor([b1, b2, t], t.id, { methodFor: () => 'FIFO' });
  eq([fifo.method, fifo.lots[0].o], ['FIFO', b1.id], 'FIFO record: oldest lot');
  const fifo2 = H.lotRecordFor([b2, b1, t].map((x, i) => i === 0 ? { ...x, datetimeUtc: '2024-12-01T10:00:00.000Z', date: '2024-12-01' } : x), t.id, { methodFor: () => 'FIFO' });
  eq(fifo2.lots[0].o, b2.id, 'FIFO record follows acquisition time, not list order');

  // outflow and shortfall
  const out = xfer('2026-03-01T10:00:00.000Z', 'Bitkey', '', '0.2', '');
  eq(H.lotRecordFor([b1, b2, out], out.id, { methodFor }).lots.map(l => l.k), ['out'], 'a from-only transfer records "out"');
  const big = xfer('2026-03-01T10:00:00.000Z', 'Bitkey', 'Cash App', '1.5', '');
  eq(H.lotRecordFor([b1, b2, big], big.id, { methodFor }).shortSats, sats(0.5), 'a shortfall is recorded');

  // which rows get records
  eq([H.needsLotRecord(s), H.needsLotRecord(t), H.needsLotRecord(out), H.needsLotRecord(b1),
    H.needsLotRecord(xfer('2026-01-01T00:00:00.000Z', '', 'Bitkey', '1', '')), H.needsLotRecord({ ...s, amount: '0' })],
    [true, true, true, false, false, false], 'records go on sells and transfers that leave a wallet');
  eq(H.lotRecordFor([b1, b2, t], b1.id), null, 'no record for a buy');
  eq(H.lotRecordFor([b1, b2, t], 'nope'), null, 'no record for a missing id');

  // stability and drift
  const early = buy('2024-06-01T10:00:00.000Z', 'Kraken', '1', 20000);
  const again = H.lotRecordFor([early, b1, b2, t, s], t.id, { methodFor, recordedAtMs: Date.parse('2026-11-12T15:01:00Z'), priceUsd: 68808.694 });
  eq(H.compareLotRecord(rec, again).status, 'match', 'an unrelated earlier insert (lot ids renumbered) still matches');
  const pricier = { ...b2, totalUsd: '60000', price: '120000' };   // edit an earlier buy: now the costliest lot
  const drift = H.compareLotRecord(rec, H.lotRecordFor([b1, pricier, t, s], t.id, { methodFor }));
  eq([drift.status, drift.removed.map(l => l.o), drift.added.map(l => l.o)], ['differs', [b1.id, b1.id], [b2.id, b2.id]], 'editing an earlier buy changes the picks: drift');
  eq(H.compareLotRecord(rec, null).status, 'differs', 'a row that can no longer be recomputed differs');
  const cents = { ...rec, lots: rec.lots.map(l => ({ ...l, b: l.b + 0.001 })) };
  eq(H.compareLotRecord(rec, cents).status, 'match', 'sub-cent basis noise is not drift');
  eq(H.compareLotRecord(rec, { ...rec, wallet: 'Ledger' }).status, 'differs', 'a different wallet differs');

  // latest record
  eq(H.latestLotRecord({}), null, 'no records');
  eq(H.latestLotRecord({ lotRecords: [rec, 'junk', again] }), again, 'latest valid record');

  // batch: one replay, same records as one at a time
  const batch = H.lotRecordsFor([b1, b2, t, s, out], [t.id, s.id, b1.id, out.id], { methodFor, recordedAtMs: Date.parse('2026-11-12T15:01:00Z'), priceFor: tx => tx.id === t.id ? 68808.694 : null });
  eq([...batch.keys()].sort(), [t.id, s.id, out.id].sort(), 'batch: records only for rows that take lots');
  eq(batch.get(t.id), H.lotRecordFor([b1, b2, t, s, out], t.id, { methodFor, recordedAtMs: Date.parse('2026-11-12T15:01:00Z'), priceUsd: 68808.694 }), 'batch record equals the single one');

  // appending: new when none, never when unchanged, appended when the picks changed
  const row = { ...t };
  const r1 = H.withLotRecord(row, rec);
  eq(r1.lotRecords.length, 1, 'first record appended');
  eq(H.withLotRecord(r1, again), r1, 'an unchanged recompute appends nothing (same row back)');
  const changed = H.lotRecordFor([b1, pricier, t, s], t.id, { methodFor, source: 'edit' });
  const r2 = H.withLotRecord(r1, changed);
  eq([r2.lotRecords.length, r2.lotRecords[0], r2.lotRecords[1].source], [2, rec, 'edit'], 'changed picks append; the earlier record is kept as is');
  eq(H.withLotRecord(r1, null), r1, 'no fresh record: nothing changes');

  // timeliness
  eq(H.isLotRecordTimely(rec), true, 'recorded a minute after: at the time');
  eq(H.isLotRecordTimely({ ...rec, recordedAt: '2026-11-14T18:00:00.000Z' }), false, 'recorded two days later: later');
  eq(H.isLotRecordTimely(null), false, 'no record is not timely');

  // self-audit over the whole ledger
  const tRec = { ...t, lotRecords: [rec] };
  const sRec = { ...s, lotRecords: [H.lotRecordFor([b1, b2, t, s], s.id, { methodFor, recordedAtMs: Date.parse('2026-11-14T18:00:00Z') })] };
  const outLate = xfer('2026-12-01T10:00:00.000Z', 'Bitkey', '', '0.1', '');
  const okAudit = H.lotRecordAudit([b1, b2, tRec, sRec, outLate], { methodFor });
  eq([okAudit.rows.map(r => [r.txId, r.status]), okAudit.unrecorded], [[[t.id, 'match'], [s.id, 'match']], 1], 'audit: both records match, the outflow has none');
  const driftAudit = H.lotRecordAudit([b1, pricier, tRec, sRec], { methodFor });
  eq(driftAudit.rows.map(r => r.status), ['differs', 'differs'], 'audit: an edited earlier buy makes later records differ');
  eq(H.lotRecordAudit([b1, b2, tRec, sRec], { methodFor: () => 'FIFO' }).rows.map(r => r.status), ['match', 'match'],
    'audit: a method change that picks the same lots is not drift');
  eq(H.lotRecordAudit([b1, b2, { ...tRec, type: 'Buy' }], { methodFor }).rows[0].status, 'differs', 'audit: a row that no longer takes lots differs');
  eq(H.lotRecordAudit([], {}), { rows: [], unrecorded: 0 }, 'audit of nothing');

  // CSV export
  const csv = H.lotRecordsCsv([b1, b2, tRec, sRec], okAudit, { year: '2026', generatedAtMs: Date.parse('2026-11-14T00:00:00Z') }).split('\r\n');
  eq(csv[0], '"Lot identification records: 2026","Generated (UTC): 2026-11-14 00:00:00"', 'records CSV header line');
  eq(csv[1].split('","').length, 23, 'records CSV has 23 columns');
  eq(csv.length, 2 + 3, 'one row per lot: transfer move + fee, sale');
  const cols = csv[2].slice(1, -1).split('","');
  eq([cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], cols[6], cols[8], cols[9], cols[10], cols[11], cols[12], cols[13], cols[14], cols[15], cols[18], cols[22]],
    ['2026-11-12 15:00:00', '', '', 'Transfer', 'Bitkey', '1', 'yes', 'when saved', 'at the time', 'HIFO', '68808.69', 'Moved', '2025-01-01 10:00:00', 'Buy 2025-01-01 Bitkey', '0.30000000', 'LT', 'yes'],
    'records CSV row: transfer, move of the $100k lot, made at the time, still matches');
  ok(csv[4].includes('"recorded later"'), 'a record made two days later says so');
  eq(H.lotRecordsCsv([b1, b2, tRec], okAudit, { year: '2025' }).split('\r\n').length, 2, 'another year: header only');
  const two = { ...tRec, lotRecords: [rec, { ...rec, source: 'rerecord', recordedAt: '2026-11-20T00:00:00.000Z' }] };
  const csv2 = H.lotRecordsCsv([b1, b2, two], H.lotRecordAudit([b1, b2, two], { methodFor }), {}).split('\r\n');
  eq(csv2.slice(2).map(l => l.slice(1, -1).split('","')).map(c => [c[5], c[6], c[8], c[22]]),
    [['1', 'no', 'when saved', ''], ['1', 'no', 'when saved', ''], ['2', 'yes', 'by Re-record', 'yes'], ['2', 'yes', 'by Re-record', 'yes']],
    'earlier records are exported too, numbered; only the latest carries the match status');
  const evil = H.lotRecordsCsv([b1, b2, { ...tRec, lotRecords: [{ ...rec, wallet: '=HYPERLINK(1)' }] }], okAudit, {}).split('\r\n')[2];
  ok(evil.includes(`"'=HYPERLINK(1)"`), 'a formula-looking wallet name is neutralised in the records CSV');

  // when the row was first logged, read from its id (newTxId: 't' + Date.now() in base 36 + …)
  const idAt = ms => 't' + ms.toString(36) + '0' + 'ab12';
  const loggedMs = Date.parse('2026-11-12T15:35:00Z');
  const logged = { ...tRec, id: idAt(loggedMs) };
  eq(H.txLoggedAt(logged), loggedMs, 'logged time decoded from the id');
  eq(H.txLoggedLag(logged), '35 min after', 'logged 35 minutes after the transfer');
  eq(H.txLoggedLag({ ...logged, id: idAt(Date.parse('2026-11-12T20:10:00Z')) }), '5 h after', 'hours');
  eq(H.txLoggedLag({ ...logged, datetimeUtc: '2026-11-08T15:00:00.000Z' }), '4 days after', 'days');
  eq(H.txLoggedLag({ ...logged, id: idAt(Date.parse('2026-11-12T14:00:00Z')) }), '', 'logged before the transaction time: no lag shown');
  eq(H.txLoggedLag({ ...logged, datetimeUtc: '2026-11-12T12:00:00.000Z' }), '', 'a row with no time of day: no lag shown');
  eq([H.txLoggedAt({ id: 'x12' }), H.txLoggedAt({ id: 't1' }), H.txLoggedAt({}), H.txLoggedAt({ id: 'tzzzzzzzz0abc' })], [null, null, null, null],
    'other id shapes and implausible times decode to nothing');
  const csvLogged = H.lotRecordsCsv([b1, b2, logged], H.lotRecordAudit([b1, b2, logged], { methodFor }), {}).split('\r\n')[2].slice(1, -1).split('","');
  eq([csvLogged[1], csvLogged[2]], ['2026-11-12 15:35:00', '35 min after'], 'records CSV carries when the row was logged');
}

// ── Form 8949-style report ──────────────────────────────────────────────────
{
  const fifo = () => 'FIFO';
  const txs = [
    buy('2023-01-10T12:00:00.000Z', 'A', '0.5', 10000),                  // $20k/BTC, long-term by 2025
    buy('2025-03-01T12:00:00.000Z', 'A', '0.5', 40000, { fee: '10' }),   // $80k/BTC + $10 fee
    xfer('2025-04-01T12:00:00.000Z', 'A', 'B', '0.2', '0'),               // internal move, never a sale
    sell('2025-06-01T12:00:00.000Z', 'A', '0.6', 60000, { fee: '6' }),    // FIFO: 0.3 old (A kept 0.3 after move) + 0.3 new
    sell('2025-07-01T12:00:00.000Z', 'B', '0.2', 20000),                  // the moved 2023 coins: long-term
  ];
  const r = H.form8949Report(txs, { methodFor: fifo, year: 2025 });
  eq(r.rows.map(x => [x.longTerm, x.dateAcquired, x.dateSold, x.sats]), [
    [false, '03/01/2025', '06/01/2025', 30000000],
    [true, '01/10/2023', '06/01/2025', 30000000],
    [true, '01/10/2023', '07/01/2025', 20000000],
  ], 'one row per lot per sale, short-term first, transferred lots keep their acquisition date');
  const sale1 = r.rows.filter(x => x.dateSold === '06/01/2025');
  eq(sale1.reduce((n, x) => n + x.proceedsCents, 0), 5999400, 'a sale\'s rows add up to its net proceeds exactly (total − fee)');
  eq(sale1.map(x => x.basisCents), [2400600, 600000], 'basis from the lot, purchase fee included, split by sats');
  eq(r.rows.every(x => x.gainCents === x.proceedsCents - x.basisCents), true, 'gain = proceeds − basis on every row');
  eq([r.shortTerm.count, r.longTerm.count, r.longTerm.gainCents], [1, 2, 2999700 - 600000 + 2000000 - 400000], 'part totals');
  eq(r.rows.some(x => x.wallet === 'B' && x.dateSold === '04/01/2025'), false, 'the internal transfer is not a row');

  // Odd cents: three equal lots sharing $100.00 → 33.34 + 33.33 + 33.33
  const odd = H.form8949Report([buy('2025-01-01T12:00:00.000Z', 'A', '0.1', 1), buy('2025-01-02T12:00:00.000Z', 'A', '0.1', 1),
    buy('2025-01-03T12:00:00.000Z', 'A', '0.1', 1), sell('2025-02-01T12:00:00.000Z', 'A', '0.3', 100)], { methodFor: fifo });
  eq(odd.rows.map(x => x.proceedsCents), [3334, 3333, 3333], 'remainder cents go to the largest fraction, first row on ties');

  // Excluded sale, oversell, no-basis inflow, estimated reward, fees and sends
  const mixed = H.form8949Report([
    xfer('2025-01-01T12:00:00.000Z', '', 'A', '0.1', '0'),                                   // inflow, unknown basis
    reward('2025-01-02T12:00:00.000Z', 'A', '0.1', { usdValueAtReceipt: '5000', usdValueSource: 'estimated_backfill' }),
    sell('2025-02-01T12:00:00.000Z', 'A', '0.3', 30000),                                     // 0.1 sats over the tracked lots
    buy('2025-03-01T12:00:00.000Z', 'A', '1', 50000),
    sell('2025-03-02T12:00:00.000Z', 'A', '0.1', 5000, { excludeStats: true }),
    xfer('2025-03-03T12:00:00.000Z', 'A', '', '0.1', '0.0001'),                              // send out + its fee
  ], { methodFor: fifo, includeFees: false });
  eq(mixed.rows.length, 3, 'inflow, reward and the shortfall each get a row');
  eq(mixed.rows.filter(x => x.noBasis).length, 2, 'the inflow and the shortfall have no basis');
  eq(mixed.rows.find(x => x.shortfall)?.dateAcquired, 'UNKNOWN', 'an oversold amount still reports its proceeds, acquisition unknown');
  eq(mixed.rows.reduce((n, x) => n + x.proceedsCents, 0), 3000000, '…so the sale\'s proceeds are all reported');
  eq(mixed.rows.find(x => x.estimated)?.basisCents, 500000, 'an estimated reward basis is used and flagged');
  eq([mixed.notes.excludedSales, mixed.notes.sentOut, mixed.notes.feeDisposals, mixed.notes.shortfallRows, mixed.notes.noBasisRows, mixed.notes.estimatedRows],
    [1, 1, 1, 1, 1, 1], 'excluded sales, sends and BTC fees are counted, not reported');
  eq(H.form8949Report(txs, { methodFor: fifo, year: 2024 }).rows, [], 'year filter by the sale\'s UTC date');

  // Fees paid in BTC and sends: disposals valued at that day's close
  const prices = { '2025-05-01': 100000 };
  const feeTxs = [
    buy('2024-01-01T12:00:00.000Z', 'A', '1', 40000),                     // $40k/BTC, long-term by May 2025
    xfer('2025-05-01T12:00:00.000Z', 'A', 'B', '0.5', '0.0001'),          // internal move: only the fee is a disposal
    xfer('2025-05-01T13:00:00.000Z', 'A', '', '0.1', '0'),                // send out
    T('2025-06-01T12:00:00.000Z', { type: 'Consolidation', wallet: 'B', fee: '0.00002' }), // no price that day
  ];
  const withFees = H.form8949Report(feeTxs, { methodFor: fifo, prices });
  eq(withFees.rows.map(r => [r.kind, r.sats, r.proceedsCents, r.basisCents]), [
    ['fee', 10000, 1000, 400],
    ['fee', 2000, 0, 80],
  ], 'BTC fees are rows by default: proceeds at the day\'s close, basis from the lot; the internal move and the send are not');
  eq([withFees.notes.feeRows, withFees.notes.noPriceRows, withFees.notes.sentOut], [2, 1, 1], 'a fee on a day with no price is flagged; the send is counted');
  ok(/no BTC price/i.test(withFees.rows[1].notes) && /network fee/.test(withFees.rows[0].description), 'fee rows say what they are');
  const withSends = H.form8949Report(feeTxs, { methodFor: fifo, prices, includeSends: true });
  eq(withSends.rows.find(r => r.kind === 'out')?.proceedsCents, 1000000, 'with includeSends, a send is a row at the day\'s close');
  const noFees = H.form8949Report(feeTxs, { methodFor: fifo, prices, includeFees: false });
  eq([noFees.rows.length, noFees.notes.feeDisposals, noFees.years], [0, 2, ['2025']], 'without fees: no rows, but the fees are counted and the year still listed');

  // A year whose only Sell has no wallet is still listed, and says why there are no rows
  const unplaced = H.form8949Report([buy('2025-01-01T12:00:00.000Z', 'A', '1', 100), sell('2025-02-01T12:00:00.000Z', '', '1', 200)], { methodFor: fifo });
  eq([unplaced.years, unplaced.rows.length, unplaced.notes.unplacedSales], [['2025'], 0, 1], 'a Sell with no wallet is counted, not silently dropped');
  eq(r.years, ['2025'], 'years with sales');

  const csv = H.form8949Csv(r, { year: 2025, generatedAtMs: Date.parse('2026-01-02T03:04:05Z') }).split('\r\n');
  eq(csv[1], H.F8949_COLUMNS.map(c => `"${c}"`).join(','), 'column header in Form 8949 order');
  eq(csv[2].split(',').slice(0, 9), ['"0.30000000 BTC"', '"03/01/2025"', '"06/01/2025"', '"29997.00"', '"24006.00"', '""', '""', '"5991.00"', '"Short-term"'], 'a row as written');
  const loss = H.form8949Csv(H.form8949Report([buy('2025-01-01T12:00:00.000Z', '=A', '1', 100), sell('2025-02-01T12:00:00.000Z', '=A', '1', 40)]), {}).split('\r\n')[2];
  ok(loss.includes('"-60.00"') && loss.includes('"\'=A"'), 'a loss is negative; a formula-like wallet name is defused');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
