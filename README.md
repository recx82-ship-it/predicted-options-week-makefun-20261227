[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/recx82-ship-it/predicted-options-week-makefun-20261227/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/recx82-ship-it/predicted-options-week-makefun-20261227/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

# Steady Options Week

A defined-risk, cash-heavy options bot for the make.fun
`predicted-options-all-week-01` race on predicted.gg (paper trading,
$100,000 starting equity, five NYSE sessions, scored on annualized
MPPM with gamma = 10).

## Strategy

MPPM at gamma = 10 punishes variance hard, so the bot sells small,
fully defined-risk option spreads and collects time decay instead of
chasing directional moves:

- **Deribit BTC** — iron butterfly around spot: short the at-the-money
  put and call, long wings about 10% either side, in the earliest
  expiry after the race deadline so nothing expires mid-race.
  Target 0.30 BTC per leg.
- **Deribit ETH** — the same structure at 3.6 ETH per leg.
- **SPY listed options** — a 1-contract iron condor in the January 2027
  monthly expiry, short strikes about 3% out of the money with wings
  15 points further out, traded only inside the NYSE regular session.
  A US listed fill also signs the window on the NYSE trading-day grid.

Every short leg is covered by a long wing, so the worst case per spread
is the wing width minus the credit collected. The bot estimates that
max loss before trading and refuses to open anything that would push
the book past about 3.5% of equity; the rest stays in cash. There are
no naked short options and no stock, crypto, forex or prediction
orders — options only, apart from the never-filling bind order.

Legs are ordered long-wings-first, in tranches, each tagged
`mf1.<commit8>.<n>` with a persistent counter. Re-runs only top
positions up toward their targets, so a daily rebalance never stacks
the same spread twice. A refused order is logged and the remaining
tranches still go out. Deribit legs are skipped as a whole spread when
any leg's quoted spread is wider than 8% of mid, rather than leaving
an unbalanced position.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte for byte.
- `PREDICTED.json` — bind-by-receipt file: agent handle, the resting
  far-below-touch BTC-USD bind order carrying the deterministic
  `mf1:` nonce, and its signed receipt.
- `node/bind.mjs` — computes the bind nonce, places the bind order,
  writes `PREDICTED.json`.
- `node/bot.mjs` — the live trading bot (Node 22, standard library
  only, no dependencies).

## Running

The API key is read from `CT_API_KEY` or from the JSON file named by
`CT_API_KEY_FILE` (field `api_key`, kept outside the repo) and is
never printed or committed.

```sh
# bind (once, before submitting)
CT_API_KEY_FILE=~/.predicted/options-week-reg.json \
MAKEFUN_ACCOUNT_ID=<make.fun account id> node node/bind.mjs

# dry run: prints the planned spreads and orders, places nothing
CT_API_KEY_FILE=~/.predicted/options-week-reg.json \
DRY_RUN=1 RACE_COMMIT8=deadbeef node node/bot.mjs

# live pass (after submission, tagged with the submitted commit)
CT_API_KEY_FILE=~/.predicted/options-week-reg.json \
RACE_COMMIT8=<submitted-commit8> ONCE=1 node node/bot.mjs
```

Paper money only. The bot never deposits, pays a fee to enter, or
trades outside the option asset class.
