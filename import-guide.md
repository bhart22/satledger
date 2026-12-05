# SatLedger CSV Import Format — Instructions for an AI Assistant

You are helping convert someone's Bitcoin transaction history (exchange exports, wallet
exports, spreadsheets, notes) into a CSV file that **SatLedger** (satledger.com) can import.
Read this whole document before producing output. The rules below come directly from how the
app's importer and accounting code work; a row that breaks them is either rejected or, worse,
accepted with the wrong meaning and silently skews balances and cost basis.

This guide lives at https://satledger.com/import-guide.md. A sample file with one row of every
transaction type is at https://satledger.com/sample-import.csv. Match its layout exactly.

If you are a person rather than an AI: you can hand both links to an AI assistant along with
your exchange exports, or follow the guide yourself in a spreadsheet.

---

## 1. What SatLedger is (so the rules make sense)

- A Bitcoin-only portfolio tracker that runs entirely in the browser. Every transaction is
  **BTC moving into, out of, or between named wallets**, optionally with a USD value.
- There are exactly **five transaction types**: `Buy`, `Sell`, `Transfer`, `Reward`,
  `Consolidation`. Everything in the source data must be mapped to one of these, or left out.
- **Wallet balances are computed from transactions**, not entered. Wallet names must be
  spelled **identically** on every row: matching is exact and case-sensitive, so `Ledger` and
  `ledger` are two different names, and the app will not register both.
- **A wallet name must be registered before its BTC counts in Holdings.** The Import Preview
  lists every name in the file that isn't a registered wallet yet and offers to add it, with a
  type and lot method. A name left unregistered still appears in the transaction list and
  charts, but its balance is left out of Holdings until it is added under Settings → Wallets.
- It keeps two cost-basis views: an average-cost pool on the Dashboard, and per-wallet tax lots
  on the Harvest tab. Both are driven by the same fields below, which is why each type only
  uses certain columns.
- **The lot method is set per wallet** (HIFO by default, or FIFO). Exchanges usually close lots
  oldest first (FIFO) unless the customer picks lots or sets a standing order; Robinhood does.
  Tell the user to set exchange wallets to FIFO, or whatever their exchange uses, so the
  Harvest tab matches the exchange's own tax-lot screen and 1099-DA.
- **Internal transfers between the user's own wallets are not buys or sells.** Moving coins from
  an exchange to a hardware wallet must be a `Transfer` with both wallets named — never a
  `Sell` from one plus a `Buy` into the other. Getting this wrong creates fake taxable sales and
  fake purchases.
- Only BTC is tracked. Other coins, fiat deposits/withdrawals, and trades between non-BTC assets
  are **omitted** entirely. (A trade that spends BTC to get another coin is a BTC `Sell`; a trade
  that spends another coin to get BTC is a BTC `Buy` — value both in USD.)

---

## 2. File format

- Plain CSV, UTF-8, comma-separated, **one header row** followed by one row per transaction.
  The first line is always skipped as the header, even if it holds a transaction, so a file
  without a header silently loses its first row.
- **13 columns on every row, in this order** (header text is not checked, but use it):

```
Date,Type,Wallet,Wallet2,Amount,Price,Fee,TotalUSD,Notes,TxHash,ExcludeStats,TimeUTC,RewardCategory
```

- The last two columns are optional and may be left off entirely (files with 11 columns import
  as before). If any row uses them, emit all 13 columns on every row.
- Never trim trailing empty columns below 11: a row with 9 or fewer columns whose 8th column is
  text is read as an older layout and its fields shift.
- Put a field in double quotes if it contains a comma; escape a quote inside it as `""`.
- **No line breaks inside any field** (the importer splits on newlines before parsing quotes).
- **Numbers: plain decimals only.** No `$`, no thousands separators, no scientific notation,
  no currency codes. Use `.` as the decimal point. An unquoted `1,234.50` splits the row
  apart; a quoted `"1,234.50"` is worse, because it is read as `1` with no error.
- BTC amounts: up to **8 decimal places** (1 satoshi = 0.00000001). Never round a BTC amount to
  fewer decimals than the source has; never invent extra precision. If the source is in
  satoshis, divide by 100,000,000.
- USD values: 2 decimals is fine.
- File must be under 4 MB.
- **Write the file directly; don't open and re-save it in Excel.** Excel turns long numeric
  transaction IDs into scientific notation, which breaks the transaction-hash check in §5, and
  may rewrite dates and amounts.

### Column reference

| # | Column | Meaning |
|---|--------|---------|
| 1 | `Date` | The day of the transaction. **Use `YYYY-MM-DD`.** Interpreted as a **UTC** calendar day. (`MM/DD/YYYY` and `YYYYMMDD` are also accepted, but use ISO.) |
| 2 | `Type` | One of `Buy`, `Sell`, `Transfer`, `Reward`, `Consolidation` (see §3). |
| 3 | `Wallet` | The wallet/exchange the BTC is in (Buy/Sell/Reward/Consolidation), or the **source** wallet (Transfer). |
| 4 | `Wallet2` | **Transfer only:** the **destination** wallet. Leave blank for every other type. |
| 5 | `Amount` | BTC amount, always **positive**. Direction comes from the type and wallet columns, never from a minus sign. Blank only for Consolidation. |
| 6 | `Price` | USD per 1 BTC at the time. Used by Buy, Sell and (optionally) Reward. Blank for Transfer/Consolidation. |
| 7 | `Fee` | **Units depend on type:** Buy/Sell → **USD**. Transfer/Consolidation → **BTC**. Reward → leave blank. |
| 8 | `TotalUSD` | Buy: total USD spent excluding the fee. Sell: total USD received before the fee. If given, it overrides `Amount × Price`. Blank for other types. |
| 9 | `Notes` | Free text. Optional. |
| 10 | `TxHash` | On-chain transaction id. Optional; most useful on Transfers and Consolidations. |
| 11 | `ExcludeStats` | `true` or `false` (any case; anything else counts as `false`). `true` keeps the BTC in balances but leaves the row out of cost basis and P&L. Default `false`. |
| 12 | `TimeUTC` | Optional. Time of day **in UTC** on the row's `Date`: `HH:MM` or `HH:MM:SS` (24-hour; a trailing `Z` or fraction of a second is fine). If blank, the row is placed at 12:00 UTC. An unreadable time makes the row unreadable rather than guessing. |
| 13 | `RewardCategory` | Optional, **Reward rows only**: `Cash back`, `Referral`, `Interest` or `Other` (any case, or `cash_back`). Blank or anything else means `Cash back`. |

---

## 3. The five types — which fields each uses, and why

### `Buy` — BTC acquired for USD (or another asset valued in USD)
- Required: `Date`, `Wallet`, `Amount`, `Price`.
- Recommended: `TotalUSD` (the exact USD spent, before fee), `Fee` in **USD**.
- Effect: `Wallet` balance + `Amount`. Cost basis = `TotalUSD` (or `Amount × Price`) + `Fee`.
- Why `TotalUSD` matters: exchanges round, so `Amount × Price` often differs from what was really
  charged by cents. When the source shows the real dollar total, put it here.
- If the exchange charged its fee **in BTC** instead of USD, convert it to USD at the trade price,
  and use the BTC actually received as `Amount`.

### `Sell` — BTC disposed of for USD (or another asset valued in USD)
- Required: `Date`, `Wallet`, `Amount`, `Price`.
- Recommended: `TotalUSD` (gross USD received), `Fee` in **USD**.
- Effect: `Wallet` balance − `Amount`. Proceeds = `TotalUSD` (or `Amount × Price`) − `Fee`;
  realized gain/loss is computed against cost basis.
- **Spending BTC on goods/services is also a `Sell`** (a disposal at fair market value), not a
  Transfer, if the user wants it treated as a taxable event.
- The wallet must hold enough BTC at that point in time; otherwise the app shows a negative
  balance. Make sure the coins are in that wallet first (via Buy/Transfer rows dated earlier).

### `Transfer` — BTC moving on-chain or between accounts. Meaning depends on which wallets are filled in:

| `Wallet` (from) | `Wallet2` (to) | Meaning | Effect |
|---|---|---|---|
| filled | filled | **Internal move** between two of the user's wallets | From − (Amount + Fee); To + Amount. Portfolio only loses the network fee. Not a buy or sell. |
| filled | blank | **Outflow** to somewhere not tracked (gift, someone else's wallet) | From − (Amount + Fee). The coins leave with their share of cost basis. **Not** counted as a sale. |
| blank | filled | **Inflow** from outside (gift received, coins from before tracking began) | To + Amount. No cost basis is known, so the coins are excluded from basis calculations. |

- Required: `Date`, `Amount`, and at least one of `Wallet`/`Wallet2`.
- `Fee` is the **network (miner) fee in BTC**, paid by the sending wallet **in addition to**
  `Amount`. `Amount` is what **arrived** at the destination. If an export only shows the total
  that left the source, subtract the fee to get `Amount`.
- Leave `Price` and `TotalUSD` blank — a transfer has no USD value in this app.
- **Most important rule in this document:** when the source data shows a withdrawal from one of
  the user's accounts and a matching deposit into another of the user's accounts (same day,
  same amount minus fee, often the same txid), emit **one** Transfer row with both wallets
  named. Do not emit two rows, and do not emit a Sell + Buy.
- If coins arrived from outside and you *do* know what was paid for them, use a `Buy` instead of
  an inflow Transfer so they get a cost basis.

### `Reward` — BTC received as income (credit-card cash back, referral bonus, interest, mining, airdrop)
- Required: `Date`, `Wallet`, `Amount`.
- Optional: `Price` = USD per BTC on the day received. If the source states the value, fill it
  in: the importer stores `Amount × Price` as the reward's value at receipt, entered by the user.
  If blank, the app uses that day's closing price instead, and marks the basis as estimated.
- Leave `Fee`, `TotalUSD` and `Wallet2` blank.
- Effect: `Wallet` + `Amount`; cost basis = `Amount × price on receipt`.
- Set `RewardCategory` (`Cash back`, `Referral`, `Interest`, `Other`). Left blank, the reward
  is categorized as "Cash back"; the user can change it in the app.

### `Consolidation` — combining UTXOs inside one wallet (sending to yourself)
- Required: `Date`, `Wallet`, `Fee` (**BTC**).
- Leave `Amount` blank (it is the only type allowed to have no amount). Leave `Wallet2`,
  `Price`, `TotalUSD` blank.
- Effect: only the fee leaves `Wallet`. Use this for a self-send within the same wallet, not a
  Transfer to itself.

---

## 4. Type names: use the canonical five

The importer also accepts some synonyms case-insensitively (`purchase`, `sale`, `withdrawal`,
`deposit`, `send`, `receive`, `income`, `mining`, `staking`, `airdrop`, `interest`), but **do
not rely on them**. In particular, `Deposit` and `Receive` become a `Transfer` that still reads
column 3 as the *source*, so a "Deposit into Ledger" row with `Ledger` in column 3 would be
recorded as BTC **leaving** Ledger. Always map to one of the five names and fill
`Wallet`/`Wallet2` per §3.

Any other type value (e.g. `Fee`, `Convert`, `Swap`) makes the row unreadable and it is
skipped.

---

## 5. Dates, ordering and duplicates

- **Dates and times are UTC.** If the source gives local timestamps, convert to UTC first, then
  split into `Date` and `TimeUTC`. (A trade at 9 pm US Eastern on Dec 31 is Jan 1, 02:00 UTC.)
  The app shows the user's own time zone; it stores UTC.
- **Give `TimeUTC` whenever the source has it.** Rows are ordered by time. Rows without a time
  sit at 12:00 UTC, and rows at the same instant keep the order they appear in the file. So sort
  the output by date and time, and within a day put untimed rows in the order they really
  happened — e.g. the Buy before the Transfer that moves those coins, and the Transfer before a
  Sell from the destination wallet.
- **Duplicates:** each row is compared with the transactions already in the app on UTC date,
  type, wallet and amount (compared in satoshis, so `0.06` and `0.06000000` are the same). Each
  existing transaction can match only **one** row of the file, and a match also requires:
  - the same `TimeUTC`, when both have one (a row without a time matches any time), and
  - the same `TxHash`, when both have one.
- So two real, identical buys on the same day **both import**: emit them as two rows (with
  times if known). Re-importing the same file is safe: every row comes back as a duplicate.
  And a later file with times dedupes against an earlier import of the same history without
  them.

---

## 6. Rows that are rejected

The importer skips (and counts as "Unreadable Rows") any row where:
- there are fewer than 6 columns;
- `Date` is missing or not a real calendar date;
- `Type` isn't recognized;
- `Amount` is missing, zero, negative, or not a number (except `Consolidation`).

The import shows a preview (new / duplicate / unreadable counts) before anything is saved, so the
user can check the counts before confirming.

---

## 7. Mapping checklist for the AI

Work through the source data and, for each record:

1. **Is BTC involved?** If not, drop it.
2. **Is it a pair of legs of one movement between the user's own accounts?** → one `Transfer`
   with both wallets. Ask the user which accounts are theirs if unsure.
3. **BTC in, paid with money/another asset** → `Buy`. **BTC out, received money/goods** → `Sell`.
4. **BTC in for free (cash back, interest, referral, mining)** → `Reward`.
5. **BTC in from outside with no known cost** → `Transfer` with only `Wallet2`.
   **BTC out to someone else, not a sale** → `Transfer` with only `Wallet`.
6. **Self-send to clean up UTXOs** → `Consolidation` with the BTC fee.
7. Put fees in the right **unit** for the type (USD for Buy/Sell, BTC for Transfer/Consolidation).
8. Use one consistent name per wallet throughout (e.g. `Coinbase`, `Ledger Cold`, `Strike`).
9. Keep all amounts positive, full precision, no formatting.
10. Sort by UTC date and time, preserving real order within a day; fill `TimeUTC` when the
    source has times.
11. Before handing over the file, compute each wallet's running balance in date order using the
    effects in §3 and confirm **no wallet ever goes negative**, and that ending balances match
    what the user actually holds. Report any mismatch to the user rather than inventing rows
    to fix it.
12. List for the user anything you dropped, merged, or had to assume.

---

## 8. The sample file, row by row

```
Date,Type,Wallet,Wallet2,Amount,Price,Fee,TotalUSD,Notes,TxHash,ExcludeStats,TimeUTC,RewardCategory
2024-01-15,Buy,Coinbase,,0.06000000,42500.00,7.50,2550.00,Weekly DCA buy,,false,14:32:05,
2024-02-03,Reward,Fold,,0.00012345,43100.00,,,Credit card cash back,,false,,Cash back
2024-03-01,Transfer,Coinbase,Ledger Cold,0.04000000,,0.00002000,,Move to cold storage,1111…,false,16:10:00,
2024-04-10,Transfer,,Ledger Cold,0.01000000,,,,Received from outside (no known cost basis),2222…,false,,
2024-05-20,Transfer,Ledger Cold,,0.00500000,,0.00001500,,Sent to a wallet I don't track,3333…,false,,
2024-06-12,Consolidation,Ledger Cold,,,,0.00003100,,"Combined 6 UTXOs, low-fee window",4444…,false,,
2024-08-08,Sell,Coinbase,,0.01000000,61000.00,3.05,610.00,Partial sale,,false,09:00:00,
2024-09-01,Buy,Strike,,0.00200000,58000.00,0,116.00,Bought for my nephew - keep out of P&L,,true,,
```

Some rows have a `TimeUTC` and some don't, to show both; a real file should give a time on
every row whose source has one.

1. **Buy** 0.06 BTC on Coinbase at $42,500: $2,550 spent + $7.50 USD fee → basis $2,557.50.
2. **Reward** of 12,345 sats into Fold, valued at $43,100/BTC (Price could be left blank).
3. **Transfer (internal)** 0.04 BTC Coinbase → Ledger Cold; Coinbase also pays a 0.00002 BTC
   network fee. Not a sale.
4. **Transfer (inflow)** 0.01 BTC into Ledger Cold from outside; no cost basis.
5. **Transfer (outflow)** 0.005 BTC sent out of Ledger Cold, plus 0.000015 BTC fee. Not a sale.
6. **Consolidation** in Ledger Cold: only the 0.000031 BTC fee leaves. Amount blank. Notes is
   quoted because it contains a comma.
7. **Sell** 0.01 BTC on Coinbase at $61,000: $610 gross − $3.05 USD fee.
8. **Buy** with `ExcludeStats=true`: counted in the Strike balance, ignored for cost basis/P&L.

Ending balances: Coinbase 0.00998 BTC, Ledger Cold 0.044954 BTC, Fold 0.00012345 BTC,
Strike 0.002 BTC.

---

## 9. How the user imports it

In SatLedger, go to **Settings → General → Data Management → Import File** and choose the `.csv`
file. The Import Preview shows the counts of new, duplicate and unreadable rows, and lists any
wallet names that aren't registered yet. Check the counts, choose a type and lot method for each
new wallet, then confirm.

Importing a CSV **adds** to existing data (it never replaces it). Do **not** produce a `.json`
file: a JSON file is treated as a full backup restore and **replaces all** of the user's
existing data.

### After importing: checklist for the user

1. **Wallets registered.** Every wallet in the file appears under Settings → Wallets, and
   Holdings on the Dashboard is not zero. If a name was skipped, add it there ("Unregistered
   Wallet Names" has an "Add as wallet" button).
2. **Lot method per wallet.** Exchange wallets match the exchange (usually FIFO). Change it in
   Settings → Wallets → Edit.
3. **Balances match reality.** Compare each wallet's balance with the exchange or the wallet
   app, in sats. A difference usually means a missing reward, a fee counted twice, or a
   transfer that should subtract its network fee.
4. **Past lots recorded.** On the Harvest tab, "Record past lots" saves which lots each past
   sale or transfer used. These records are dated today and marked "recorded later".
5. **Backup downloaded.** Settings → Export → Backup & Restore → Download Full Backup.

To start over, use **Reset Data…** under Settings → General → Data Management → Danger Zone. It
keeps a Recovery Snapshot of the data it replaced, which can be restored from Settings → Export.

---

## 10. Robinhood

This section comes from one user's full import in December 2026, not from Robinhood's
documentation, and Robinhood may change any of it. Check the endpoint and field names against
Robinhood's current Crypto Trading API docs, and the final balance against the account.

Robinhood has no usable crypto CSV export. The Tax Center CSVs hold 1099 form data, the account
activity report leaves crypto out, and the web History page hides each recurring buy's BTC
quantity until the row is expanded. What works:

- **Buys and sells:** Robinhood's official Crypto Trading API, with a **read-only** key the user
  creates. `GET /api/v1/crypto/trading/orders/?symbol=BTC-USD` returns every order, including
  recurring buys; follow the `next` link to page through. Use `created_at` (convert to UTC and
  split into `Date` and `TimeUTC`), `side`, `state` (keep only `filled`), `filled_asset_quantity` and `average_price`.
  Run this as a script on the user's own computer. Never put an API key into SatLedger or into
  the CSV.
- **Transfers and rewards** are not in that API. Copy them from History (types "Crypto
  Transfers" and "Rewards").
- **TotalUSD** is the dollars actually charged, which can differ by a cent from quantity ×
  average price. Robinhood's lot cost per BTC is the charged dollars divided by the quantity.
- **Fee** is `0` for Robinhood buys: there is no separate fee.
- **"BTC sent"** on a transfer includes the network fee. `Amount` is what arrived:
  BTC sent − fee.
- Set the Robinhood wallet's lot method to **FIFO**.
