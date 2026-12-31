// @ts-check

import { O } from '@theseus/util'
import { legTime, universeData } from '@theseus/domain'

/*
    what a pilot can do from a station, with the sums done.
    a model is bad at arithmetic, so it gets the profit of every haul,
    not a table of prices.
*/

/**
 * @typedef {{ to: string, years: number }} Leg
 * @typedef {{ pay: number, get: number }} Quote - what a player pays and gets for one unit
 * @typedef {Leg & { gid?: string, units?: number, pay?: number, get?: number, profit?: number, then?: Move }} Move
 *     a haul has a gid. an empty flight has none: `then` is the best haul that waits there
 * @typedef {{ stid: string, capacity: number, velocity: number, acceleration: number }} Hull
 * @typedef {(stid: string) => Promise<{ gid: string, price_buy: string, price_sell: string }[]>} Read
 */

// a price drifts slowly, so all pilots share one read of a market
const FRESH = 5000

export class Scout {

    /** @type { Map<string, { at: number, quotes: Promise<Map<string, Quote>> }> } */
    markets = new Map

    /** @param { typeof universeData } [data] */
    constructor({ routes, goods } = universeData) {
        this.goods  = goods
        this.routes = O.groupBy(routes, r => r.from)
    }

    /**
     * @param  {string} stid
     * @param  {Read} read
     * @return {Promise<Map<string, Quote>>}
     */
    market(stid, read) {
        const known = this.markets.get(stid)
        if (known && Date.now() - known.at < FRESH) return known.quotes

        const quotes = read(stid).then(rows => this.quotes(rows))
        this.markets.set(stid, { at: Date.now(), quotes })
        quotes.catch(() => this.markets.delete(stid))
        return quotes
    }

    /**
     * a packaged module sells here too, but only a commodity makes a haul.
     *
     * @param  {{ gid: string, price_buy: string, price_sell: string }[]} rows
     * @return {Map<string, Quote>}
     */
    quotes(rows) {
        return new Map(rows
            .filter(r => this.goods[ r.gid ]?.kind === 'commodity')
            .map(r => [ r.gid, { pay: +r.price_buy, get: +r.price_sell }]))
    }

    /**
     * @param  {string} from
     * @param  {Hull} ship
     * @return {Leg[]}
     */
    legs(from, ship) {
        return (this.routes[ from ] ?? []).map(({ to, ly, c }) =>
            ({ to, years: legTime(ly, c, ship.velocity, ship.acceleration) }))
    }

    /**
     * every haul from a station that earns, the best one first.
     *
     * @param  {string} from
     * @param  {Hull} ship
     * @param  {number} credits
     * @param  {Read} read
     * @return {Promise<Move[]>}
     */
    async hauls(from, ship, credits, read) {
        const here = await this.market(from, read)
        const list = await Promise.all(this.legs(from, ship).map(async leg => {
            const there = await this.market(leg.to, read)
            return [ ...here ].map(([ gid, { pay }]) => {
                const get   = there.get(gid)?.get ?? 0
                const units = Math.floor(Math.min(credits / pay, ship.capacity / this.goods[ gid ].volume))
                return { ...leg, gid, units, pay, get, profit: units * (get - pay) }
            })
        }))
        return list.flat().filter(h => h.profit > 0).sort((a, b) => b.profit - a.profit)
    }

    /**
     * what a docked pilot can do: every haul that earns, then every empty flight.
     *
     * @param  {Hull} ship
     * @param  {number} credits
     * @param  {Read} read
     * @return {Promise<Move[]>}
     */
    async moves(ship, credits, read) {
        const hauls = await this.hauls(ship.stid, ship, credits, read)
        const hops  = this.legs(ship.stid, ship).map(async leg =>
            ({ ...leg, then: (await this.hauls(leg.to, ship, credits, read))[ 0 ] }))
        return [ ...hauls, ...await Promise.all(hops) ]
    }
}
