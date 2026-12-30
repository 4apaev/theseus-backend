// @ts-check

import Sync from 'garage/sync'

import { Fail, echo } from '@theseus/util'

/*
    a local model behind llama-server. the schema limits the answer, so
    the answer is always json of the right shape.
*/

const MAX_TOKENS = 2500

// a pick from a list needs no long thinking, and thinking costs 15 times the time
const QUICK = { chat_template_kwargs: { enable_thinking: false }}

// muse has no switch, only a level. qwen refuses both at once
const LESS = { reasoning_effort: 'low' }

/**
 * @template T
 * @typedef {{ pick: T, ms: number, tokensIn: number, tokensOut: number }} Answer
 */

export class Model {

    /**
     * @param {string} name - a section of models.ini
     * @param {string} base
     */
    constructor(name, base) {
        this.name = name
        this.mode = name === 'muse' ? LESS : QUICK
        this.url  = `${ base }/v1/chat/completions`
    }

    /**
     * @param  {string} system
     * @param  {string} text
     * @param  {object} schema - json schema of the answer
     * @return {Promise<Answer<any>>}
     */
    async ask(system, text, schema) {
        const t0 = performance.now()
        const rs = /** @type { any } */ (await new Sync('POST', this.url, {
            ...this.mode,
            model          : this.name,
            max_tokens     : MAX_TOKENS,
            response_format: { type: 'json_schema', json_schema: { name: 'pick', schema }},
            messages       : [
                { role: 'system', content: system },
                { role: 'user', content: text },
            ],
        }).then(echo, echo))

        rs.ok || Fail.raise(rs.status ?? 502, `${ this.name }: ${ rs.body?.error?.message ?? rs.message ?? 'no answer' }`)
        return {
            pick     : JSON.parse(rs.body.choices[ 0 ].message.content),
            ms       : performance.now() - t0,
            tokensIn : rs.body.usage.prompt_tokens,
            tokensOut: rs.body.usage.completion_tokens,
        }
    }
}
