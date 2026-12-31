import test   from 'node:test'
import assert from 'node:assert/strict'

import { personaTable, page } from '#sim/report.js'

test('personaTable groups by persona and sorts by average', () => {
    const cast = {
        sim_ripley: 'careful',
        sim_deckard: 'dice',
        sim_ash: 'careful',
    }
    const wallets = [
        { handle: 'sim_ripley', balance: '1100', profit: '100.4' },
        { handle: 'sim_deckard', balance: '1300', profit: '300.6' },
        { handle: 'sim_ash', balance: '900', profit: '-50.2' },
        { handle: 'sim_stranger', balance: '9999', profit: '9999' },
    ]
    const traders = [
        { handle: 'sim_ripley', trades: 2 },
        { handle: 'sim_deckard', trades: 5 },
        { handle: 'sim_ash', trades: 1 },
    ]

    assert.deepEqual(personaTable(cast, wallets, traders), [
        { persona: 'dice', players: 1, average: 301, best: 301, worst: 301, trades: 5 },
        { persona: 'careful', players: 2, average: 25, best: 100, worst: -50, trades: 3 },
    ])
})

test('personaTable counts a player with no trades row as 0 trades', () => {
    const cast = { sim_ripley: 'careful' }
    const wallets = [{ handle: 'sim_ripley', balance: '1050', profit: '50' }]

    assert.deepEqual(personaTable(cast, wallets, []), [
        { persona: 'careful', players: 1, average: 50, best: 50, worst: 50, trades: 0 },
    ])
})

test('page escapes html in a thought why', () => {
    const html = page({
        run: { seed: 1, players: 1, minutes: 1, turns: 1 },
        clock: { time_scale: 1, drift_interval: 1000, drift_per_year: 1, interest_rate: 0 },
        summary: { requests: 0 },
        personas: [],
        tries: [],
        thoughts: [{
            handle: 'sim_ripley', at: 't0', to: 'b', gid: void 0, units: 0,
            why: '<script>alert(1)</script>',
        }],
        game: { visits: [], goods: [], stations: [], traders: [], wallets: [], clock: [], relativity: []},
        invariants: [],
        rejects: [],
        events: [],
        routes: [],
        tables: [],
        errors: [],
        asked: {},
        answered: {},
        replies: [],
    })

    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('<h2>what the pilots thought</h2>'))
    assert.ok(html.includes('<summary>1 picks</summary>'))
})
