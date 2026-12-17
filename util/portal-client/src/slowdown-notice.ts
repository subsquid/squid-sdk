import type {HttpResponse} from '@subsquid/http-client'
import type {Logger} from '@subsquid/logger'

type Headers = Pick<HttpResponse['headers'], 'get' | 'has'>

const REMIND_AFTER_MS = 60 * 60 * 1000

const WARNING = `
==================================================================
⚠️  Data allowance used up
------------------------------------------------------------------

The portal slows down your historical streams.
See your usage and options at https://portal.sqd.dev/app
==================================================================
`

const REMINDER =
    'data allowance used up: the portal slows down historical streams. ' +
    'See your usage and options at https://portal.sqd.dev/app'

/**
 * Tells the user that the portal slows their streams because the organization used up its data
 * allowance. Every response carries the usage, so one instance serves all the streams of a client.
 */
export class SlowdownNotice {
    private over = false
    private newestAsOf = Number.NEGATIVE_INFINITY
    private warnedAt?: number

    constructor(private log?: Logger) {}

    observe(headers: Headers): void {
        let state = headers.get('x-sqd-usage-state')
        let asOf = Date.parse(headers.get('x-sqd-usage-as-of') ?? '')
        if (state == null || Number.isNaN(asOf)) return

        let newer = asOf > this.newestAsOf
        if (newer) this.newestAsOf = asOf

        // Over the allowance with no floor: the plan slows nothing.
        let over = state === 'over' && headers.has('x-sqd-usage-floor-bytes-per-sec')
        if (over !== this.over) {
            // The replicas of a portal learn about a change at different times, so an answer with
            // older usage must not undo it.
            if (!newer) return

            if (!over && this.warnedAt !== undefined) {
                this.log?.info('the portal serves historical data at full speed again')
            }

            this.over = over
            this.warnedAt = undefined
        }

        // The portal does not slow real-time data, also when the organization is over its allowance.
        if (!over || headers.get('x-sqd-data-source') !== 'network') return

        if (this.warnedAt === undefined || Date.now() - this.warnedAt >= REMIND_AFTER_MS) {
            this.log?.warn(this.warnedAt === undefined ? WARNING : REMINDER)
            this.warnedAt = Date.now()
        }
    }
}
