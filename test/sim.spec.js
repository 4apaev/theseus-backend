import test   from 'node:test'
import assert from 'node:assert/strict'

import { Scout } from '#sim/scout.js'
import { Pilot } from '#sim/players/pilot.js'
import { Stats } from '#sim/stats.js'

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
    return Object.assign(new Pilot(model, new Scout(WORLD)), { asked })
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
