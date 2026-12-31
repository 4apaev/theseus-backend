// @ts-check

/*
    who a pilot is. a prompt changes what a model says more than what it
    does, so a persona also limits the moves that the model can see and
    the units that it can buy.
*/

/**
 * @typedef { import('../scout.js').Move } Move
 * @typedef {{ credits: number, seen: Set<string> }} Mind - what a pilot has, and where it has been
 */

const isHaul = m => Boolean(m.gid)
const isHop  = m => !m.gid

export class Trader {
    name  = 'trader'
    words = 'you are a trader. you want the most credits.'

    /**
     * the moves that the model sees. the scout puts the best haul first.
     *
     * @param  {Move[]} moves
     * @param  {Mind} mind
     * @return {Move[]}
     */
    list(moves, mind) {
        return [ ...moves.filter(isHaul).slice(0, 6), ...moves.filter(isHop) ]
    }

    /**
     * @param  {Move} move
     * @param  {number} want
     * @param  {number} credits
     * @return {number}
     */
    units(move, want, credits) {
        return Math.min(want, move.units ?? 0)
    }

    /**
     * the money of a move, in words. a persona can hide it.
     *
     * @param  {Move} move
     * @return {string}
     */
    money({ pay, get, units, profit }) {
        return `: pay ${ Math.round(pay) }, get ${ Math.round(get) }, up to ${ units } units, profit ${ Math.round(profit) }`
    }
}

/** short legs, and half of the credits at most */
export class Careful extends Trader {
    name  = 'careful'
    words = 'you are a careful trader. you want short legs and sure profits. you never put more than half of your credits in one haul.'

    /**
     * @param  {Move[]} moves
     * @param  {Mind} mind
     * @return {Move[]}
     */
    list(moves, mind) {
        const near = moves.filter(m => m.years < 1.5)
        return super.list(near.length ? near : moves, mind)
    }

    /**
     * @param  {Move} move
     * @param  {number} want
     * @param  {number} credits
     * @return {number}
     */
    units(move, want, credits) {
        return Math.min(super.units(move, want, credits), Math.floor(credits / 2 / move.pay) || 0)
    }
}

/** the 3 biggest hauls and the 3 biggest promises, always with a full hold */
export class Risky extends Trader {
    name  = 'risky'
    words = 'you are a risky trader. you put all your credits on the biggest profit, however far it is.'

    /**
     * @param  {Move[]} moves
     * @return {Move[]}
     */
    list(moves) {
        const hops = moves.filter(isHop).sort((a, b) => (b.then?.profit ?? 0) - (a.then?.profit ?? 0))
        return [ ...moves.filter(isHaul).slice(0, 3), ...hops.slice(0, 3) ]
    }

    /**
     * @param  {Move} move
     * @return {number}
     */
    units(move) {
        return move.units ?? 0
    }
}

/** new stations first, one move for each, and no word about money */
export class Psycho extends Trader {
    name  = 'psycho'
    words = 'you are a madman. money bores you. you go where nobody goes, and you say why in one wild sentence.'

    /**
     * @param  {Move[]} moves
     * @param  {Mind} mind
     * @return {Move[]}
     */
    list(moves, { seen }) {
        const one   = [ ...new Map(moves.map(m => /** @type {[string, Move]} */ ([ m.to, m ])).reverse()).values() ]
        const fresh = one.filter(m => !seen.has(m.to))
        return fresh.length ? fresh : one
    }

    /**
     * @param  {Move} move
     * @return {string}
     */
    money({ units }) {
        return `, up to ${ units } units`
    }
}

/** @type { Record<string, new () => Trader> } */
export const PERSONAS = { trader: Trader, careful: Careful, risky: Risky, psycho: Psycho }
