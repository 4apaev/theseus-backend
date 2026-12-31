// @ts-check

/*
    a player that thinks. the scout lists the moves with their sums, and
    the model picks one. one pick is a whole haul - buy, fly, sell - so
    the model cannot change its mind between the buy and the flight.

    a turn does one step of the haul and returns.
*/

/**
 * @typedef { import('../scout.js').Move } Move
 * @typedef { import('../player.js').Player & { trip?: Trip, note?: string, lands?: number, seen?: Set<string> }} Flier
 *     no turn before `lands`. `seen` holds the stations it has been to
 * @typedef {{ to: string, gid?: string, units?: number }} Trip - no gid: an empty flight
 */

const RULES = `you are a pilot in an interstellar trade game. you own one ship.
you get a numbered list of moves. a haul buys a good here, flies it to the station and sells it there. an empty flight only moves you.
long legs cost time: other pilots trade while you fly. pick one move, and how many units to buy.`

// a pilot waits this long after a failure
const PAUSE = 5000

const TRADED = /trade\.(executed|rejected)/
const FLOWN  = /ship\.(departed|travel\.rejected)/

export class Pilot {

    /**
     * @param {import('../model.js').Model} model
     * @param {import('../scout.js').Scout} scout
     * @param {import('./personas.js').Trader} persona
     */
    constructor(model, scout, persona) {
        this.name    = persona.name
        this.model   = model
        this.scout   = scout
        this.persona = persona
    }

    /** one small question. it loads the model, and a bad setup stops the run here */
    ready() {
        return this.model.ask('answer in json', 'say ok', {
            type      : 'object',
            required  : [ 'ok' ],
            properties: { ok: { type: 'boolean' }},
        })
    }

    /**
     * @param {Flier} p
     * @param {Flier[]} peers
     * @param {import('../stats.js').Stats} stats
     */
    async turn(p, peers, stats) {
        if (Date.now() < (p.lands ?? 0)) return

        await p.hydrate()
        if (p.ship?.status !== 'docked') return

        try {
            await this.step(p, stats)
        }
        catch (e) {
            stats.error(this.name, e.code ?? 0, e.message)
            p.lands = Date.now() + PAUSE
        }
    }

    /**
     * one step of the haul: choose, fly or sell.
     *
     * @param {Flier} p
     * @param {import('../stats.js').Stats} stats
     */
    async step(p, stats) {
        if (!p.trip) return await this.unload(p) || this.choose(p, stats)
        if (p.trip.to !== p.ship.stid) return this.fly(p, stats)
        if (p.trip.gid) return this.sell(p, stats)
        p.trip = void 0
    }

    /**
     * cargo with no trip comes from a lost answer. sell it here.
     *
     * @param  {Flier} p
     * @return {Promise<boolean>} true, when the hold had cargo
     */
    async unload(p) {
        const { body: [ held ] } = await p.req('GET', `/api/ship/${ p.ship.sid }/cargo`)
        if (held) p.trip = { to: p.ship.stid, gid: held.gid, units: +held.quantity }
        return Boolean(held)
    }

    /**
     * asks the model for a move, then buys the cargo or plans an empty flight.
     *
     * @param {Flier} p
     * @param {import('../stats.js').Stats} stats
     */
    async choose(p, stats) {
        const { body: { balance }} = await p.req('GET', '/api/player/me')
        const seen  = (p.seen ??= new Set).add(p.ship.stid)
        const moves = this.persona.list(await this.scout.moves(p.ship, +balance, reader(p)), { credits: +balance, seen })
        const { pick, ...cost } = await this.model.ask(`${ RULES }\n${ this.persona.words }`, this.brief(p, +balance, moves), schemaOf(moves))
        const move  = moves[ pick.move - 1 ]
        const units = this.persona.units(move, pick.units, +balance)

        stats.thoughts.push({ handle: p.handle, at: p.ship.stid, to: move.to, gid: units ? move.gid : void 0, units, why: pick.why, ...cost })
        return units
            ? this.buy(p, move, units, stats)
            : p.trip = { to: move.to }
    }

    /**
     * a station does not tell its stock. half the order is the next guess.
     *
     * @param {Flier} p
     * @param {Move} move
     * @param {number} units
     * @param {import('../stats.js').Stats} stats
     */
    async buy(p, move, units, stats) {
        const { gid, to, pay } = move
        const { sid, stid } = p.ship
        stats.ask('buy')
        const e = await p.command('buy', '/api/market/buy', { gid, sid, stid, quantity: units, price_unit_max: +(pay * 1.1).toFixed(4) }, TRADED)

        if (e?.event_type.includes('executed'))
            return p.trip = { gid, to, units }

        p.note = `the station refused ${ units } ${ gid }: ${ e?.payload.reason ?? 'no answer' }`
        if (e?.payload.reason === 'insufficient stock' && units > 1)
            return this.buy(p, move, units >> 1, stats)
    }

    /**
     * @param {Flier} p
     * @param {import('../stats.js').Stats} stats
     */
    async fly(p, stats) {
        const { sid, stid: from } = p.ship
        stats.ask('travel')
        const e = await p.command('travel', `/api/ship/${ sid }/travel`, { from, to: p.trip.to }, FLOWN)
        if (e?.payload.arrives) p.lands = Date.parse(e.payload.arrives)
    }

    /**
     * @param {Flier} p
     * @param {import('../stats.js').Stats} stats
     */
    async sell(p, stats) {
        const { sid, stid } = p.ship
        const { gid, units } = p.trip
        const { price_sell } = (await reader(p)(stid)).find(r => r.gid === gid)

        stats.ask('sell')
        const e = await p.command('sell', '/api/market/sell', { gid, sid, stid, quantity: units, price_unit_min: +(+price_sell * .8).toFixed(4) }, TRADED)
        p.trip = void 0
        p.note = e?.payload.price_total
            ? `you sold ${ units } ${ gid } at ${ stid } for ${ Math.round(e.payload.price_total) } credits`
            : `the station refused your ${ gid }: ${ e?.payload.reason ?? 'no answer' }`
    }

    // ── the words ────────────────────────────────────────────

    /**
     * @param  {Flier} p
     * @param  {number} credits
     * @param  {Move[]} moves
     * @return {string}
     */
    brief(p, credits, moves) {
        return `you are at ${ p.ship.stid }. credits ${ Math.round(credits) }. last result: ${ p.note ?? 'you start' }
moves:
${ moves.map((m, i) => `${ i + 1 }. ${ this.line(m) }`).join('\n') }`
    }

    /**
     * @param  {Move} m
     * @return {string}
     */
    line(m) {
        return m.gid
            ? `haul ${ this.deal(m) }`
            : `fly empty to ${ m.to }, ${ time(m.years) }. the best haul there: ${ m.then ? this.deal(m.then) : 'none' }`
    }

    /**
     * @param  {Move} m
     * @return {string}
     */
    deal(m) {
        return `${ m.gid } to ${ m.to }, ${ time(m.years) }${ this.persona.money(m) }`
    }
}

/**
 * @param  {Flier} p
 * @return {import('../scout.js').Read}
 */
function reader(p) {
    return async stid => (await p.req('GET', `/api/station/${ stid }/market`)).body
}

/**
 * @param  {number} years
 * @return {string}
 */
function time(years) {
    return years < .1
        ? `${ (years * 365).toFixed(1) } days`
        : `${ years.toFixed(1) } years`
}

/**
 * the model can pick only a move from the list.
 *
 * @param  {Move[]} moves
 * @return {object} json schema of the answer
 */
function schemaOf(moves) {
    return {
        type      : 'object',
        required  : [ 'why', 'move', 'units' ],
        properties: {
            why  : { type: 'string', maxLength: 200 },
            move : { type: 'integer', enum: moves.map((_, i) => i + 1) },
            units: { type: 'integer', minimum: 0 },
        },
        additionalProperties: false,
    }
}
