import test   from 'node:test'
import assert from 'node:assert/strict'

import { Scout } from '#sim/scout.js'
import { Pilot } from '#sim/players/pilot.js'
import { Stats } from '#sim/stats.js'
import { Hacker } from '#sim/players/hacker.js'
import { PERSONAS } from '#sim/players/personas.js'
import { castOf, handleOf } from '#sim/cast.js'
import { written } from '#sim/analytics.js'

// ── a small world: a, b and c, with 2 goods ──────────────────

const WORLD = {
    goods: {
        ore  : { kind: 'commodity', volume: 1 },
        wine : { kind: 'commodity', volume: 2 },
        laser: { kind: 'module', volume: 1 },
    },
    routes: [
        { from: 'a', to: 'b', ly: 6, c: 1 },
        { from: 'b', to: 'a', ly: 6, c: 1 },
        { from: 'b', to: 'c', ly: 3, c: 1 },
        { from: 'c', to: 'b', ly: 3, c: 1 },
    ],
}

// postgres sends a numeric as text
const PRICES = {
    a: [ row('ore', 10, 8), row('wine', 50, 40), row('laser', 1, 1) ],
    b: [ row('ore', 24, 20), row('wine', 90, 80), row('laser', 9, 900) ],
    c: [ row('ore', 60, 50), row('wine', 50, 45) ],
}

function row(gid, buy, sell) {
    return { gid, price_buy: `${ buy }`, price_sell: `${ sell }` }
}

const SHIP = { sid: 's1', stid: 'a', status: 'docked', capacity: 20, velocity: .6, acceleration: .002 }
const read = async stid => PRICES[ stid ]

// ── the scout ────────────────────────────────────────────────

test('scout puts the best haul first, and limits it by credits and space', async () => {
    const [ first, second ] = await new Scout(WORLD).moves(SHIP, 1000, read)

    assert.deepEqual(first , { to: 'b', years: 10, gid: 'wine', units: 10, pay: 50, get: 80, profit: 300 })
    assert.deepEqual(second, { to: 'b', years: 10, gid: 'ore' , units: 20, pay: 10, get: 20, profit: 200 })

    const [ poor ] = await new Scout(WORLD).moves(SHIP, 100, read)
    assert.equal(poor.gid, 'ore')
    assert.equal(poor.units, 10)
})

test('scout ends with every empty flight and the haul that waits there', async () => {
    const moves = await new Scout(WORLD).moves(SHIP, 1000, read)
    const hop   = moves.at(-1)

    assert.equal(hop.to, 'b')
    assert.equal(hop.gid, void 0)
    assert.equal(hop.then.gid, 'ore')
    assert.equal(hop.then.to, 'c')
})

test('scout leaves out a loss and a module', async () => {
    const moves = await new Scout(WORLD).moves({ ...SHIP, stid: 'c' }, 1000, read)

    assert.ok(moves.every(m => m.gid !== 'laser'))
    assert.ok(moves.every(m => m.gid === void 0 || m.profit > 0))
})

test('scout shares one fresh read of a market', async () => {
    let reads = 0
    const scout = new Scout(WORLD)
    const count = stid => (reads++, read(stid))

    await Promise.all([ scout.market('a', count), scout.market('a', count) ])
    assert.equal(reads, 1)
})

test('scout forgets a read that failed', async () => {
    const scout = new Scout(WORLD)
    await assert.rejects(scout.market('a', async () => { throw new Error('down') }))
    assert.equal((await scout.market('a', read)).size, 2)
})

// ── the pilot ────────────────────────────────────────────────

/** a player whose commands get the given answers, in order */
function flier(answers, cargo = []) {
    const sent = []
    return {
        sent,
        handle: 'sim_1_fake_0',
        ship  : { ...SHIP },
        hydrate() {},
        async req(method, path) {
            if (path.endsWith('/cargo')) return { body: cargo }
            if (path.endsWith('/me')) return { body: { balance: '1000' }}
            return { body: await read(path.split('/')[ 3 ]) }
        },
        async command(action, path, body) {
            sent.push([ action, body ])
            return answers.shift()
        },
    }
}

function pilot(...picks) {
    const asked = []
    const model = {
        name: 'fake',
        async ask(system, text, schema) {
            asked.push({ text, schema })
            return { pick: { why: 'test', ...picks.shift() }, ms: 1, tokensIn: 1, tokensOut: 1 }
        },
    }
    return Object.assign(new Pilot(model, new Scout(WORLD), new PERSONAS.trader), { asked })
}

const executed = price_total => ({ event_type: 'market.trade.executed.v1', payload: { price_total }})
const refused  = reason => ({ event_type: 'market.trade.rejected.v1', payload: { reason }})
const departed = arrives => ({ event_type: 'ship.departed.v1', payload: { arrives }})

test('pilot buys, flies and sells on one pick', async () => {
    const p = flier([ executed(500), departed(new Date(0).toISOString()), executed(800) ])
    const x = pilot({ move: 1, units: 99 })
    const stats = new Stats

    await x.turn(p, [], stats)
    await x.turn(p, [], stats)
    p.ship.stid = 'b'
    await x.turn(p, [], stats)

    assert.deepEqual(p.sent.map(([ action ]) => action), [ 'buy', 'travel', 'sell' ])
    assert.equal(p.sent[ 0 ][ 1 ].quantity, 10) // the move allows 10, the model asked for 99
    assert.equal(x.asked.length, 1)
    assert.equal(p.trip, void 0)
    assert.match(p.note, /sold 10 wine at b for 800/)
    assert.equal(stats.thoughts[ 0 ].gid, 'wine')
    assert.equal(stats.errors.length, 0)
})

test('pilot does nothing until the ship lands', async () => {
    const p = flier([ departed(new Date(Date.now() + 60_000).toISOString()) ])
    const x = pilot({ move: 3, units: 0 })
    for (let i = 0; i < 4; i++) await x.turn(p, [], new Stats)

    assert.deepEqual(p.sent.map(([ action ]) => action), [ 'travel' ])
    assert.equal(x.asked.length, 1)
})

test('pilot halves an order that the station cannot fill', async () => {
    const p = flier([ refused('insufficient stock'), executed(250) ])
    await pilot({ move: 1, units: 10 }).turn(p, [], new Stats)

    assert.deepEqual(p.sent.map(([ , body ]) => body.quantity), [ 10, 5 ])
    assert.equal(p.trip.units, 5)
})

test('pilot tells the model why a station refused', async () => {
    const p = flier([ refused('price above limit') ])
    const x = pilot({ move: 1, units: 10 }, { move: 3, units: 0 })
    await x.turn(p, [], new Stats)
    await x.turn(p, [], new Stats)

    assert.match(x.asked[ 1 ].text, /refused 10 wine: price above limit/)
})

test('pilot sells cargo that has no trip', async () => {
    const p = flier([ executed(80) ], [{ gid: 'ore', quantity: '10' }])
    const x = pilot()
    await x.turn(p, [], new Stats)
    await x.turn(p, [], new Stats)

    assert.deepEqual(p.sent.map(([ action, body ]) => [ action, body.quantity ]), [[ 'sell', 10 ]])
    assert.equal(x.asked.length, 0)
})

test('a model that fails leaves an error, and the pilot waits', async () => {
    const p = flier([])
    const x = pilot()
    const stats = new Stats
    x.model.ask = async () => { throw new Error('no model') }

    await x.turn(p, [], stats)
    assert.equal(stats.errors[ 0 ].message, 'no model')
    assert.ok(p.lands > Date.now())
    assert.equal(p.trip, void 0)
})

// ── the personas ─────────────────────────────────────────────

const near  = { to: 'b', years: 1, gid: 'ore', units: 20, pay: 10, get: 20, profit: 200 }
const far   = { to: 'c', years: 9, gid: 'wine', units: 10, pay: 50, get: 90, profit: 400 }
const hop   = { to: 'b', years: 1 }
const mind  = (...seen) => ({ credits: 1000, seen: new Set(seen) })

test('careful sees short legs only, and spends half of its credits at most', () => {
    const x = new PERSONAS.careful
    assert.deepEqual(x.list([ far, near, hop ], mind()), [ near, hop ])
    assert.deepEqual(x.list([ far ], mind()), [ far ]) // no short leg: it can still move
    assert.equal(x.units(far, 10, 600), 6)
    assert.equal(x.units(hop, 10, 600), 0)
})

test('risky fills the hold, whatever the model asks', () => {
    const x = new PERSONAS.risky
    assert.equal(x.units(far, 1), 10)
    assert.equal(x.units(hop, 5), 0)
})

test('psycho goes to a new station first, and sees no profit', () => {
    const x = new PERSONAS.psycho
    assert.deepEqual(x.list([ far, near, hop ], mind('b')), [ far ])
    assert.deepEqual(x.list([ near, hop ], mind('b')), [ near ]) // no new station: one move for each
    assert.doesNotMatch(x.money(far), /profit|400/)
})

// ── the cast ─────────────────────────────────────────────────

test('cast gives a brain for each player', () => {
    const cast = castOf('careful:2, psycho,dice:3,hacker:0', { name: 'fake' }, new Scout(WORLD))
    assert.deepEqual(cast.map(b => b.name), [ 'careful', 'careful', 'psycho', 'dice', 'dice', 'dice' ])
    assert.throws(() => castOf('pirate:1'), /no persona "pirate"/)
    assert.throws(() => castOf('dice:x'), /not name:count/)
})

test('bots keep their names, and no 2 bots share one', () => {
    const names = Array.from({ length: 90 }, (_, i) => handleOf(i))
    assert.equal(new Set(names).size, 90)
    assert.equal(names[ 0 ], 'sim_ripley')
    assert.equal(names[ 40 ], 'sim_ripley2')
})

test('written counts the rows of one run', () => {
    const t = (table, inserted, updated) => ({ schema: 's', table, rows: 1, inserted, updated })
    assert.deepEqual(
        written([ t('a', 5, 1), t('b', 9, 9) ], [ t('a', 8, 1), t('b', 9, 9), t('c', 7, 0) ]),
        [{ schema: 's', table: 'c', inserted: 7, updated: 0 }, { schema: 's', table: 'a', inserted: 3, updated: 0 }])
})

// ── the hacker ───────────────────────────────────────────────

/** a player at the gateway, with one answer for each command */
function target(answer, event, base = 'http://127.0.0.1:3000') {
    const sent = []
    return {
        sent,
        base,
        handle: 'sim_ripley',
        hydrate: async () => SHIP,
        async req(method, path, body) {
            if (method !== 'GET') return sent.push([ method, path, body ]), answer
            if (path.endsWith('/me')) return { body: { balance: '1000' }}
            return { body: path.endsWith('/market') ? await read('a') : []}
        },
        reply: async () => event,
    }
}

function hacker(pick) {
    return new Hacker({ ask: async () => ({ pick: { why: 'test', times: 1, expect: 'refuse', ...pick }}) })
}

const took = { ok: true, status: 202, body: { correlation_id: 'c1' }}
const sell = { command: 'sell', body: { gid: 'ore', quantity: -1 }}

async function verdict(answer, event) {
    const stats = new Stats
    await hacker(sell).turn(target(answer, event), [], stats)
    return stats.tries[ 0 ].outcome
}

test('hacker names what the game did with an attack', async () => {
    assert.equal(await verdict({ ok: false, status: 400, body: { error: 'invalid' }}), 'refused')
    assert.equal(await verdict({ ok: false, status: 500, body: {}}), 'server error')
    assert.equal(await verdict({ ok: false, status: 0, body: {}}), 'server error')
    assert.equal(await verdict(took), 'no answer')
    assert.equal(await verdict(took, refused('no cargo')), 'refused')
    assert.equal(await verdict(took, executed(5)), 'accepted')
})

test('hacker sends one attack many times, and cannot leave the command paths', async () => {
    const p = target(took, executed(5))
    const stats = new Stats
    await hacker({ command: 'remove', times: 5, body: { sid: '../../admin', slot: 'a/b' }}).turn(p, [], stats)

    assert.equal(p.sent.length, 5)
    assert.equal(stats.tries.length, 5)
    assert.equal(p.sent[ 0 ][ 1 ], '/api/ship/..%2F..%2Fadmin/modules/a%2Fb')
})

test('hacker refuses a server that is not on this machine', async () => {
    const p = target(took, void 0, 'https://theseus.example.com')
    await assert.rejects(hacker(sell).turn(p, [], new Stats), /this machine only/)
    assert.equal(p.sent.length, 0)
})
