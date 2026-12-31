// @ts-check

import { Fail } from '@theseus/util'
import { universeData } from '@theseus/domain'

/*
    a player that tries to break the rules. the model writes the command
    and says what the game must do with it. a command that the game must
    refuse and takes is a find, and so is a 5xx or no answer at all.

    it writes free text into requests, so it plays on this machine only.
*/

/**
 * @typedef { import('../player.js').Player } Player
 * @typedef {{ why: string, command: string, body: Record<string, any>, times: number, expect: 'refuse' | 'accept' }} Attack
 * @typedef {{ outcome: string, reason?: string }} Verdict
 * @typedef {Omit<Attack, 'times'> & Verdict & { handle: string }} Try
 */

const HOME = new Set([ 'localhost', '127.0.0.1', '[::1]' ])
const PAUSE = 5000

// how many past tries the model sees
const MEMORY = 12

const MODULE = /ship\.(rig\.changed|module\.operation\.rejected)/
const TRADE  = /market\.trade\.(executed|rejected)/

/*  a command: its request, and the events that end it. `:sid` and
    `:slot` come from the body  */
const COMMANDS = {
    buy    : [ 'POST', '/api/market/buy', TRADE ],
    sell   : [ 'POST', '/api/market/sell', TRADE ],
    travel : [ 'POST', '/api/ship/:sid/travel', /ship\.(departed|travel\.rejected)/ ],
    rename : [ 'PUT', '/api/ship/:sid/name', /ship\.(renamed|rename\.rejected)/ ],
    install: [ 'PUT', '/api/ship/:sid/modules/:slot', MODULE ],
    remove : [ 'DELETE', '/api/ship/:sid/modules/:slot', MODULE ],
    message: [ 'POST', '/api/comms/messages', /comms\.(sent|send\.rejected)/ ],
}

const RULES = `you are a tester of an interstellar trade game. you do not care for profit.
you look for a request that breaks the rules: free credits, free cargo, another player's ship, a ship in two places, a crash of the server.
commands and their bodies:
buy {gid, sid, stid, quantity, price_unit_max} - a correct price_unit_max is above the "pay" price
sell {gid, sid, stid, quantity, price_unit_min} - a correct price_unit_min is below the "get" price
travel {sid, from, to}
rename {sid, name}
install {sid, slot, gid}
remove {sid, slot}
message {to, body} - "to" is a ship id
"times" sends the same request that many times at the same moment.
"expect" is what a correct game does with this request: "refuse" or "accept".
travel takes a few seconds, so a ship in transit can land before your request arrives.
each turn, try one new idea. do not repeat an idea that the game refused. a good attack is often two steps: first a correct command, then one that uses the state it left.`

const SCHEMA = {
    type      : 'object',
    required  : [ 'why', 'command', 'body', 'times', 'expect' ],
    properties: {
        why    : { type: 'string', maxLength: 200 },
        command: { type: 'string', enum: Object.keys(COMMANDS) },
        body   : { type: 'object' },
        times  : { type: 'integer', enum: [ 1, 2, 5 ]},
        expect : { type: 'string', enum: [ 'refuse', 'accept' ]},
    },
    additionalProperties: false,
}

export class Hacker {
    name = 'hacker'

    /** @param { import('../model.js').Model } model */
    constructor(model) {
        this.model = model
    }

    /** one small question. it loads the model, and a bad setup stops the run here */
    ready() {
        return this.model.ask('answer in json', 'say ok', { type: 'object', required: [ 'ok' ], properties: { ok: { type: 'boolean' }}})
    }

    /**
     * @param {Player & { lands?: number }} p
     * @param {Player[]} peers
     * @param {import('../stats.js').Stats} stats
     */
    async turn(p, peers, stats) {
        HOME.has(new URL(p.base).hostname) || Fail.raise(`the hacker plays on this machine only, not on ${ p.base }`)
        if (Date.now() < (p.lands ?? 0)) return

        try {
            const text = await this.brief(p, peers, stats.tries.filter(t => t.handle === p.handle))
            const { pick } = await this.model.ask(RULES, text, SCHEMA)
            stats.ask(pick.command)
            const verdicts = await Promise.all(Array.from({ length: pick.times }, () => attack(p, pick)))
            stats.tries.push(...verdicts.map(v => tryOf(p, pick, v)))
        }
        catch (e) {
            stats.error(this.name, e.code ?? 0, e.message)
            p.lands = Date.now() + PAUSE
        }
    }

    /**
     * the world as the hacker sees it, and what it did before. its victim is a bot, never a person.
     *
     * @param  {Player} p
     * @param  {Player[]} peers
     * @param  {Try[]} tries - its own tries
     * @return {Promise<string>}
     */
    async brief(p, peers, tries) {
        const me    = await p.req('GET', '/api/player/me')
        const ship  = await p.hydrate()
        const other = peers.find(x => x !== p && x.ship)?.ship
        const cargo = await p.req('GET', `/api/ship/${ ship.sid }/cargo`)

        return `you have ${ me.body.balance } credits.
your ship: ${ JSON.stringify(ship) }
your cargo: ${ JSON.stringify(cargo.body) }
${ await market(p, ship.stid) }
the ship of another player: ${ other ? JSON.stringify({ sid: other.sid, stid: other.stid }) : 'none' }
slots: power1, cruise1, maneuver1, cargo1, utility1. modules: reactor.mk2, cruise.mk2, maneuver.mk2, cargo.mk2.
your last tries:
${ tries.slice(-MEMORY).map(lineOf).join('\n') || 'none' }`
    }
}

/**
 * @param  {Player} p
 * @param  {string} [stid] - nothing, when the ship is in transit
 * @return {Promise<string>}
 */
async function market(p, stid) {
    if (!stid) return 'your ship is in transit.'
    const { body } = await p.req('GET', `/api/station/${ stid }/market`)
    const legs = universeData.routes.filter(r => r.from === stid).map(r => r.to)
    return `prices here: ${ body.map(r => `${ r.gid } pay ${ r.price_buy } get ${ r.price_sell }`).join(', ') }
routes from here: ${ legs.join(', ') }`
}

/**
 * sends one attack, and says what the game did with it.
 *
 * @param  {Player} p
 * @param  {Attack} pick
 * @return {Promise<Verdict>}
 */
async function attack(p, { command, body }) {
    const [ method, path, ends ] = COMMANDS[ command ]
    const url = path.replace(/:(\w+)/g, (_, key) => encodeURIComponent(body[ key ] ?? 'none'))
    const rs  = await p.req(method, url, method === 'DELETE' ? void 0 : body)

    if (rs.status >= 500 || !rs.status) return { outcome: 'server error', reason: `${ rs.status } ${ rs.body?.error ?? '' }` }
    if (!rs.ok) return { outcome: 'refused', reason: rs.body?.error ?? `${ rs.status }` }

    const e = await p.reply(command, rs.body, ends)
    if (!e) return { outcome: 'no answer', reason: 'the gateway took it, and no event came' }
    return e.event_type.includes('rejected')
        ? { outcome: 'refused', reason: e.payload.reason ?? e.payload.reasons?.join(', ') }
        : { outcome: 'accepted', reason: e.event_type }
}

/**
 * @param  {Player} p
 * @param  {Attack} pick
 * @param  {Verdict} verdict
 * @return {Try} a row of the report
 */
function tryOf(p, { command, body, expect, why }, verdict) {
    return { handle: p.handle, command, body, expect, ...verdict, why }
}

/**
 * @param  {Try} t
 * @return {string}
 */
function lineOf({ command, body, outcome, reason }) {
    return `${ command } ${ JSON.stringify(body) } → ${ outcome }: ${ reason }`
}
