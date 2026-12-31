import Sync from 'garage/sync'

import { O, Is, echo, sleep, waitFor } from '@theseus/util'

/*
    one player's transport: http through Sync, the websocket feed, and
    the book of commands still waiting for their event. it holds no
    strategy - that lives in players/.
*/

// a ship in transit arrives on its own clock. check it, but not every turn
const TRANSIT_POLL = 2000

export const REPLY_TIMEOUT = 15_000

/**
 * @typedef {{ cmd: string, action: string, sent: number }} Pending
 */

export class Player {

    token   = ''
    stale   = true
    polled  = 0
    pending = /** @type { Map<string, Pending>  } */ (new Map)
    heard   = /** @type { Map<string, object[]> } */ (new Map)
    ship    = /** @type { any } */ (void 0)

    /**
     * @param {string} handle
     * @param {string} base - the url of the gateway
     * @param {import('./stats.js').Stats} stats
     * @param {() => number} rand - a seeded Math.random
     */
    constructor(handle, base, stats, rand) {
        this.handle = handle
        this.base   = base
        this.stats  = stats
        this.rand   = rand
    }

    /**
     * Sync rejects on any non-2xx, and echo settles both sides, so one
     * path handles an answer and a refusal alike.
     *
     * @param  {string} method
     * @param  {string} path
     * @param  {object} [body]
     * @return {Promise<{ ok: boolean, status: number, body: any }>} status 0: no answer
     */
    async req(method, path, body) {
        const t0 = performance.now()
        const rq = new Sync(method, path, body)

        this.token && rq.set('authorization', `Bearer ${ this.token }`)

        const pay   = await rq.then(echo, echo)
        const ms    = performance.now() - t0
        const status = pay.status ?? pay.code ?? 0

        this.stats.request(method, path, status, ms)
        pay.ok || this.stats.error(path, status, pay.body?.error ?? pay.message ?? 'no body')
        return { ok: Boolean(pay.ok), status, body: pay.body ?? O.o }
    }

    /**
     * registers and logs in.
     *
     * @param  {string} [password]
     * @return {Promise<boolean>} true, when the player has a token
     */
    async join(password = 'secret123') {
        await this.req('POST', '/api/auth/register', { handle: this.handle, password })
        const { body } = await this.req('POST', '/api/auth/login', { handle: this.handle, password })
        this.token = body.token
        return Boolean(this.token)
    }

    /**
     * the socket carries the answer to every command. a 202 only says
     * the gateway took it - the event says what the game did with it.
     *
     * @return {Promise<boolean>} false, when the socket did not open in 5 seconds
     */
    connect() {
        const url = this.base.replace(/^http/, 'ws') + `/api/feed?token=${ this.token }`
        this.ws = new WebSocket(url)
        this.ws.onmessage = m => this.settle(JSON.parse(m.data))
        this.ws.onerror = () => this.stats.error('ws', 0, 'socket error')
        return new Promise(done => {
            this.ws.onopen = () => done(true)
            sleep(5000).then(() => done(false))
        })
    }

    /**
     * matches an event to the command that caused it.
     *
     * @param {{ correlation_id: string, event_type: string }} e
     */
    settle(e) {
        this.heard.get(e.correlation_id)?.push(e)

        const p = this.pending.get(e.correlation_id)
        if (!p) return

        this.pending.delete(e.correlation_id)
        this.stale = true
        this.stats.answer(e.event_type, p.action, performance.now() - p.sent)
    }

    /**
     * a 202 parks here until its event lands, or until the clock beats it.
     *
     * @param {string} action
     * @param {{ correlation_id?: string, cmd?: string }} body - the 202 body
     */
    track(action, body) {
        body?.correlation_id
        && this.pending.set(body.correlation_id, { cmd: body.cmd, action, sent: performance.now() })
    }

    /**
     * sends a command and waits for the event that ends it. a trade
     * moves the wallet first, so its first event is not its last.
     *
     * @param  {string} action
     * @param  {string} path
     * @param  {object} body
     * @param  {RegExp} ends - the event types that end it
     * @return {Promise<{ event_type: string, payload: any } | undefined>} nothing, when no event came in time
     */
    async command(action, path, body, ends) {
        const rs = await this.req('POST', path, body)
        return this.reply(action, rs.body, ends)
    }

    /**
     * waits for the event that ends a command the gateway took.
     *
     * @param  {string} action
     * @param  {{ correlation_id?: string, cmd?: string }} body - the 202 body
     * @param  {RegExp} ends
     * @return {Promise<{ event_type: string, payload: any } | undefined>}
     */
    async reply(action, body, ends) {
        const id = body?.correlation_id
        if (!id) return

        const heard = []
        this.heard.set(id, heard)
        this.track(action, body)
        await waitFor(() => heard.some(e => ends.test(e.event_type)), REPLY_TIMEOUT).catch(echo.nil)
        this.heard.delete(id)
        return heard.find(e => ends.test(e.event_type))
    }

    /**
     * a real client re-reads after an event, not before every click.
     * a poll per action buries the game's own traffic in the mix.
     *
     * @return {Promise<any>} the ship, or nothing
     */
    async hydrate() {
        this.ship?.status !== 'docked'
        && Date.now() - this.polled > TRANSIT_POLL
        && (this.stale = true)

        if (!this.stale && this.ship) return this.ship

        const { body } = await this.req('GET', '/api/ship')
        this.ship = Is.a(body) ? body[ 0 ] : void 0
        this.stale = false
        this.polled = Date.now()
        return this.ship
    }

    close() {
        this.ws?.close()
    }
}

// ── the actions ──────────────────────────────────────────────
