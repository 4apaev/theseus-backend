@theseus/sim
================================================

- the load and data run, and the harness under it
- players are pluggable: a brain has a `name` and `turn(player, peers, stats)`
- a pilot thinks with a local model, the dice are the control group
- nothing here is a service - no schema, no kafka, no inbox/outbox

see [docs/sim.md](https://github.com/4apaev/theseus-game/blob/master/docs/sim.md) for the agent plan and the token
costs, and [scripts/readme.md](../../scripts/readme.md) for the flags.


### files

| file | role |
|------|------|
| `run.js` | tempo, retune, a loop per player. `run(opt, cast)`, a brain per player |
| `player.js` | one player's transport: http through Sync, the websocket feed, pending commands |
| `players/dice.js` | the weighted random brain |
| `players/pilot.js` | the brain with a model: one pick is a whole haul - buy, fly, sell |
| `players/personas.js` | who a pilot is: a prompt, and limits on its moves and units |
| `players/hacker.js` | the brain that sends bad commands, and names what the game did |
| `cast.js` | `--cast` to a brain for each player, and the names of the bots |
| `names.js` | 40 names from sci-fi |
| `scout.js` | the moves from a station, with their profit |
| `model.js` | one question to a local model behind llama-server |
| `stats.js` | every request, every command outcome |
| `analytics.js` | read models over the event log and `market.trades` |
| `invariants.js` | 10 rules as sql over final state |
| `report.js` | stdout, json, and the html page |
| `cleanup.js` | sweeps a run's players out of the database |


### where the output goes

| path | holds | ignored |
|------|-------|---------|
| `.reports/sim-<seed>.json` | every number the run produced, for diffing runs | yes |
| `.reports/sim-<seed>.html` | the same numbers as a page | yes |
| `.logs/*.log`, `*.pid` | the services, from `npm start` | yes |

a report is an artifact and a log is churn, so they live apart. a rerun
of a seed replaces that seed's pair - the directory holds one report per
seed, not one per run. `--out` moves them.


### three command lines

```bash
# full cycle

# start the model server, in its own terminal
cd ~/Work/LLMs && llama-server --port 8090 --cors-origins localhost --models-max 1 --models-preset ./models.ini

# start the game
npm run infra:up
npm start

# run 5 pilots and 5 dice for 10 minutes. the first pick is slow, because qwen loads then.
npm run sim -- --players 10 --pilots 5 --minutes 10 --seed 7 --model qwen --clean

# see reports
open ./.reports/sim-7.html

# see pilots thoughts
jq -r '.thoughts[] | "\(.handle)  \(.at) → \(.to)  \(.units) \(.gid // "empty")  | \(.why)"' ./.reports/sim-7.json
```

```bash
npm run sim                     # traffic + report + invariants
npm run sim --  --clean         # and sweep this run's rows when the report is written
npm run sim -- --players 10 --pilots 5 --model qwen   # 5 pilots think, 5 roll dice
npm run sim -- --cast careful:2,risky:2,psycho:1,dice:5   # personas against the dice
npm run sim -- --cast hacker:2,dice:1                     # the qa hacker
npm run sim:check               # invariants alone, against the database as it stands
npm run sim:clean -- --dry      # count what a sweep would delete
npm run sim:clean               # sweep every sim_ player
npm run sim:clean -- --prefix sim_ripley   # one bot only
```

`sim:check` needs no traffic and no sim. it answers the same rules after
a real play session, after a deploy, or in ci. it takes an optional iso
date to scope the ledger rules to rows created since then.


### who plays

| name | how it plays |
|------|--------------|
| `trader` | the best hauls, no limit. `--pilots` uses it |
| `careful` | legs under 1.5 years, half of its credits at most |
| `risky` | the 3 biggest hauls, always a full hold |
| `psycho` | a new station first. it does not see the profit |
| `hacker` | bad commands on purpose, on this machine only. it sees other bots, not people |
| `dice` | random, the control group |

a run starts with the same stock and the same bots. it removes what
these bots did in the run before, so every bot starts with new credits.

in the hacker's table, read the rows where `expect` is `refuse` and the
outcome is `accepted`, `no answer` or `server error`. the model is
often wrong about `expect`, so check a row before you call it a bug.


### the sweep

a run leaves a player behind, and every player owns a ship that
`traffic` then returns forever. 160 of 191 players in the dev database
came from sim runs - that is 84% of a 48 KB payload.

`sweep()` deletes by handle prefix, children before parents, across all
5 schemas. a real player never carries the prefix. the guard refuses a
prefix shorter than 3 characters.

`--clean` on the sim sweeps only its own bots, and only after the report
is written - the json and the html keep every number.

**the write models go for good. the projection rows do not.** kafka
still holds the events, so `npm run rebuild` refills `projection.*` with
the players a sweep removed. sweep again after a replay, or accept the
mirror.

`inbox` and `outbox` rows stay. they key on event id, not on a player,
and they are the services' own bookkeeping.


### what else can import this

- `analytics.js` holds the queries the phase 4 admin board wants. it
  imports them instead of growing a second copy of the sql.
- `invariants.js` runs anywhere a pool reaches the database.

both keep working with no sim in sight, which is why they are a package
and not a script.



## TODO

### 1. memorable names

generate random names for game bots.
si-fi classics & other pop-culture references

### 1. reuse existing bots

we talking about ~same amount of bots, ~ 10 - 20 bots per run
instead of creating each time a new ones, reuse existing.
