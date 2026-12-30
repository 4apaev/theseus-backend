import { execFile           } from 'node:child_process'
import { parseArgs as parse } from 'node:util'
import { promisify          } from 'node:util'

import Sync from 'garage/sync'

import { readEnv } from '@theseus/config'
import { A, O, each, sleep } from '@theseus/util'

import { DB } from '@theseus/db'

import { Stats  } from './stats.js'
import { sweep  } from './cleanup.js'
import { Scout  } from './scout.js'
import { Model  } from './model.js'
import { Pilot  } from './players/pilot.js'
import { report } from './report.js'
import { Player, REPLY_TIMEOUT } from './player.js'

import * as dice from './players/dice.js'

/*
    a load and data run against a LIVE stack - infra up, npm start done.

        npm run sim -- --players 30 --minutes 10 --seed 42

    every player registers, opens the websocket feed, then plays until
    the clock runs out. a brain is a player module. `--pilots` of the
    players think with a local model, and the dice play the rest.
    the report separates what the sim asked for from what the game
    answered, because the ask is a weight in players/ and the answer is
    the game itself.
*/

export function parseArgs(argv = process.argv.slice(2)) {
    const { values: v } = parse({
        args   : argv,
        options: {
            players: { short: 'p', type: 'string', default: '10' },
            pilots : { type: 'string', default: '0' },
            model  : { type: 'string', default: 'qwen' },
            llm    : { type: 'string', default: 'http://127.0.0.1:8090' },
            minutes: { short: 'm', type: 'string', default: '2' },
            seed   : { short: 's', type: 'string' },
            base   : { type: 'string', default: `http://127.0.0.1:${ readEnv('GATEWAY_PORT', 3000) }` },
            out    : { type: 'string', default: '.reports' },

            clean  : { type: 'boolean', default: false },

            'time-scale'   : { type: 'string' },
            'market-drift' : { type: 'string' },
            'interest-rate': { type: 'string' },
        },
    })
    return {
        players: +v.players,
        pilots : +v.pilots,
        model  : v.model,
        llm    : v.llm,
        minutes: +v.minutes,
        seed   : +(v.seed ?? Date.now() % 1e6),
        base   : v.base,
        out    : v.out,
        clean  : v.clean,
        tune   : defined({
            TIME_SCALE           : v[ 'time-scale' ],
            MARKET_DRIFT_INTERVAL: v[ 'market-drift' ],
            INTEREST_RATE        : v[ 'interest-rate' ],
        }),
    }
}

// only the flags the caller gave - the rest keep whatever .env holds
function defined(x) {
    const out = O.o
    return each(x, (k, v) => v === void 0 || (out[ k ] = v), out)
}

/*  the world's tempo. drift runs on the wall clock and travel does not,
    so the 2 only keep their ratio when they move together. a run at one
    tempo does not compare to a run at another - the report carries it.  */
export function tempo(tune = {}) {
    const scale = +(tune.TIME_SCALE            ?? readEnv('TIME_SCALE', 20))
    const drift = +(tune.MARKET_DRIFT_INTERVAL ?? readEnv('MARKET_DRIFT_INTERVAL', 1000))
    return {
        time_scale     : scale,
        drift_interval : drift,
        interest_rate  : +(tune.INTEREST_RATE ?? readEnv('INTEREST_RATE', 0.05)),
        drift_per_year : +(scale * 1000 / drift).toFixed(2),
    }
}

/*  services read the env at boot, so a new tempo needs a restart.
    a shell variable beats --env-file, so the children see these.  */
async function retune(tune) {
    const env = { ...process.env, ...tune }
    const exe = promisify(execFile)

    console.log('sim ⋮ retune %o - restarting services', tune)
    await exe('bash', [ 'scripts/stop.sh'  ], { env })
    await exe('bash', [ 'scripts/start.sh' ], { env })
}

/*
    mulberry32 - 32-bit seedable pseudo-random number generator
    a seeded run repeats, so a failure repeats with it.
*/
export function prng(seed) {
    let a = seed >>> 0
    return () => {
        a = a + 0x6D2B79F5 | 0
        let t = Math.imul(a ^ a >>> 15, 1 | a)
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
        return ((t ^ t >>> 14) >>> 0) / 4294967296
    }
}

// the pilots come first, the dice fill the rest
function brains({ players, pilots, model, llm }) {
    const pilot = pilots && new Pilot(new Model(model, llm), new Scout)
    return A.fill(players, i => i < pilots ? pilot : dice)
}

/*  every player has its own loop. a model thinks for seconds, and a
    slow player must not hold the others.  */
async function play(p, peers, stats, until) {
    let turns = 0
    for (; Date.now() < until; turns++) {
        await p.brain.turn(p, peers, stats)
        await sleep(200 + p.rand() * 300)
    }
    return turns
}

export async function run(opt = parseArgs(), cast = brains(opt)) {
    const stats = new Stats

    O.keys(opt.tune ?? {}).length && await retune(opt.tune)

    for (const brain of new Set(cast)) await brain.ready?.()

    const clock = tempo(opt.tune)
    const stamp = Date.now()

    console.log('sim ⋮ tempo %o', clock)

    Sync.base = opt.base
    Sync.head = new Headers({ 'content-type': 'application/json' })

    const peers = cast.map((brain, i) => O.assign(
        new Player(`sim_${ opt.seed }_${ brain.name }_${ i }`, opt.base, stats, prng(opt.seed + i + 1)),
        { brain }))

    console.log('sim ⋮ %d players, %d min, seed %d', opt.players, opt.minutes, opt.seed)

    for (const p of peers) {
        await p.join() || console.log('sim ⋮ %s failed to join', p.handle)
        await p.connect()
    }
    console.log('sim ⋮ all players online')

    // check if `util/now` can be used
    const until = Date.now() + opt.minutes * 60_000
    const turns = (await Promise.all(peers.map(p => play(p, peers, stats, until))))
        .reduce((n, x) => n + x, 0)

    // a command with no event is the interesting failure, so wait once
    await sleep(REPLY_TIMEOUT)
    stats.timeouts = peers.reduce((n, p) => n + p.pending.size, 0)
    peers.forEach(p => p.close())

    console.log('sim ⋮ %d turns, %d requests', turns, stats.http.length)
    const out = await report(stats, { ...opt, turns, stamp, clock, ranMs: opt.minutes * 60_000 })

    /*  the report already holds the numbers, so the rows can go. it
        sweeps this run's own handles, never another run's.  */
    opt.clean && await clean(opt.seed)

    return out
}

async function clean(seed) {
    const pool = DB.create({ schema: 'projection' })
    try {
        const rows = await sweep(pool, `sim_${ seed }_`)
        console.log('sim ⋮ swept %d rows', rows.reduce((n, r) => n + r.rows, 0))
    }
    finally {
        await pool.end()
    }
}
