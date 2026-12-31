import { execFile           } from 'node:child_process'
import { parseArgs as parse } from 'node:util'
import { promisify          } from 'node:util'

import Sync from 'garage/sync'

import { readEnv } from '@theseus/config'
import { O, each, sleep } from '@theseus/util'

import { DB } from '@theseus/db'

import { Stats  } from './stats.js'
import { sweep  } from './cleanup.js'
import { createAnalytics } from './analytics.js'
import { Scout  } from './scout.js'
import { Model  } from './model.js'
import { castOf, handleOf } from './cast.js'
import { report } from './report.js'
import { Player, REPLY_TIMEOUT } from './player.js'

/*
    a load and data run against a LIVE stack - infra up, npm start done.

        npm run sim -- --players 30 --minutes 10 --seed 42

    every player registers, opens the websocket feed, then plays until
    the clock runs out. `--cast careful:2,risky:2,dice:5` says who plays.
    without it, `--pilots` of the players are traders that think with a
    local model, and the dice play the rest.
    the report separates what the sim asked for from what the game
    answered, because the ask is a weight in players/ and the answer is
    the game itself.
*/

/**
 * @typedef {{ time_scale: number, drift_interval: number, interest_rate: number, drift_per_year: number }} Tempo
 * @typedef {Player & { brain: import('./cast.js').Brain }} Bot
 * @typedef {{
 *     cast   : string,
 *     model  : string,
 *     llm    : string,
 *     minutes: number,
 *     seed   : number,
 *     base   : string,
 *     out    : string,
 *     clean  : boolean,
 *     tune   : Record<string, string>,
 * }} Options
 */

/**
 * @param  {string[]} [argv]
 * @return {Options}
 */
export function parseArgs(argv = process.argv.slice(2)) {
    const { values: v } = parse({
        args   : argv,
        options: {
            players: { short: 'p', type: 'string', default: '10' },
            pilots : { type: 'string', default: '0' },
            cast   : { type: 'string' },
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
        cast   : v.cast ?? `trader:${ v.pilots },dice:${ Math.max(0, +v.players - +v.pilots) }`,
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

/**
 * only the flags the caller gave - the rest keep whatever .env holds.
 *
 * @param  {Record<string, string | undefined>} x
 * @return {Record<string, string>}
 */
function defined(x) {
    const out = O.o
    return each(x, (k, v) => v === void 0 || (out[ k ] = v), out)
}

/**
 * the world's tempo. drift runs on the wall clock and travel does not,
 * so the 2 only keep their ratio when they move together. a run at one
 * tempo does not compare to a run at another - the report carries it.
 *
 * @param  {Record<string, string>} [tune] - env values that win over .env
 * @return {Tempo}
 */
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

/**
 * services read the env at boot, so a new tempo needs a restart.
 * a shell variable beats --env-file, so the children see these.
 *
 * @param {Record<string, string>} tune
 */
async function retune(tune) {
    const env = { ...process.env, ...tune }
    const exe = promisify(execFile)

    console.log('sim ⋮ retune %o - restarting services', tune)
    await exe('bash', [ 'scripts/stop.sh'  ], { env })
    await exe('bash', [ 'scripts/start.sh' ], { env })
}

/**
 * mulberry32 - 32-bit seedable pseudo-random number generator.
 * a seeded run repeats, so a failure repeats with it.
 *
 * @param  {number} seed
 * @return {() => number} from 0 up to 1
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

/**
 * every player has its own loop. a model thinks for seconds, and a
 * slow player must not hold the others.
 *
 * @param  {Bot} p
 * @param  {Bot[]} peers
 * @param  {Stats} stats
 * @param  {number} until - ms, the end of the run
 * @return {Promise<number>} the count of turns
 */
async function play(p, peers, stats, until) {
    let turns = 0
    for (; Date.now() < until; turns++) {
        await p.brain.turn(p, peers, stats)
        await sleep(200 + p.rand() * 300)
    }
    return turns
}

/**
 * plays one run against the live stack, and writes its report.
 *
 * @param {Options} [opt]
 * @param {import('./cast.js').Brain[]} [cast] - a brain for each player
 */
export async function run(opt = parseArgs(), cast = castOf(opt.cast, new Model(opt.model, opt.llm), new Scout)) {
    const stats = new Stats

    O.keys(opt.tune ?? {}).length && await retune(opt.tune)

    for (const brain of new Set(cast)) await brain.ready?.()

    /*  the bots start fresh: same names, starting credits, empty hold.
        what they did in the run before is in its report  */
    const handles = cast.map((_, i) => handleOf(i))
    const before  = await inDb(async pool => {
        await clean(pool, handles)
        return createAnalytics(pool).tables()
    })

    const clock = tempo(opt.tune)
    const stamp = Date.now()

    console.log('sim ⋮ tempo %o', clock)

    Sync.base = opt.base
    Sync.head = new Headers({ 'content-type': 'application/json' })

    const peers = cast.map((brain, i) => O.assign(
        new Player(handles[ i ], opt.base, stats, prng(opt.seed + i + 1)),
        { brain }))
    stats.cast = O.from(peers.map(p => [ p.handle, p.brain.name ]))

    console.log('sim ⋮ %d players, %d min, seed %d', peers.length, opt.minutes, opt.seed)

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
    const out = await report(stats, { ...opt, players: peers.length, before, turns, stamp, clock, ranMs: opt.minutes * 60_000 })

    /*  the report already holds the numbers, so the rows can go. it
        sweeps the bots of this run, and no other player  */
    opt.clean && await inDb(pool => clean(pool, handles))

    return out
}

/**
 * removes all rows of these bots.
 *
 * @param {import('pg').Pool} pool
 * @param {string[]} handles
 */
async function clean(pool, handles) {
    const rows = await sweep(pool, handles)
    console.log('sim ⋮ swept %d rows of these bots', rows.reduce((n, r) => n + r.rows, 0))
}

/**
 * opens a pool for one job, and always closes it.
 *
 * @template T
 * @param  {(pool: import('pg').Pool) => Promise<T>} fx
 * @return {Promise<T>}
 */
async function inDb(fx) {
    const pool = DB.create({ schema: 'projection' })
    try {
        return await fx(pool)
    }
    finally {
        await pool.end()
    }
}
