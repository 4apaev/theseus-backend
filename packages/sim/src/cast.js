// @ts-check

import { Fail } from '@theseus/util'

import { Pilot    } from './players/pilot.js'
import { Hacker   } from './players/hacker.js'
import { PERSONAS } from './players/personas.js'
import { NAMES    } from './names.js'

import * as dice from './players/dice.js'

/*
    who plays: `careful:2,risky:2,dice:5` is 2 careful pilots, 2 risky
    pilots and 5 dice. all thinking players of a run share one model.
*/

/**
 * @typedef {{ name: string, turn: Function, ready?: Function }} Brain
 */

/**
 * @param  {string} text
 * @param  {import('./model.js').Model} model
 * @param  {import('./scout.js').Scout} scout
 * @return {Brain[]} a brain for each player
 */
export function castOf(text, model, scout) {
    return text.split(',').flatMap(part => {
        const [ name, count = '1' ] = part.trim().split(':')
        const n = +count
        n >= 0 && Number.isInteger(n) || Fail.raise(`"${ part }" is not name:count`)
        return n ? Array(n).fill(brain(name, model, scout)) : []
    })
}

/**
 * @param  {string} name
 * @param  {import('./model.js').Model} model
 * @param  {import('./scout.js').Scout} scout
 * @return {Brain}
 */
function brain(name, model, scout) {
    if (name === 'dice') return dice
    if (name === 'hacker') return new Hacker(model)
    const Persona = PERSONAS[ name ] ?? Fail.raise(`no persona "${ name }". known: ${ [ ...Object.keys(PERSONAS), 'hacker', 'dice' ].join(', ') }`)
    return new Pilot(model, scout, new Persona)
}

/**
 * the same bots play every run. bot 41 is the first name again, with a 2.
 *
 * @param  {number} i
 * @return {string}
 */
export function handleOf(i) {
    const lap = Math.floor(i / NAMES.length)
    return `sim_${ NAMES[ i % NAMES.length ] }${ lap ? lap + 1 : '' }`
}
