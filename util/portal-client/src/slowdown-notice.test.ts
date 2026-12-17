import {HttpClient} from '@subsquid/http-client'
import {Logger, type LogRecord} from '@subsquid/logger'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {PortalClient} from './client'
import {SlowdownNotice} from './slowdown-notice'

const MINUTE = 60_000
const START = Date.parse('2026-12-16T12:00:00Z')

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
const RECOVERY = 'the portal serves historical data at full speed again'

type HeaderValues = Record<string, string | undefined>

function headers(values: HeaderValues): Headers {
    let present = Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined)
    return new Headers(present)
}

/** The answer of a portal that slows the stream, with usage computed `minute` minutes after the start. */
function over(minute: number, override: HeaderValues = {}): Headers {
    return headers({
        'x-sqd-data-source': 'network',
        'x-sqd-usage-state': 'over',
        'x-sqd-usage-floor-bytes-per-sec': '500000',
        'x-sqd-usage-as-of': new Date(START + minute * MINUTE).toISOString(),
        ...override,
    })
}

function within(minute: number, override: HeaderValues = {}): Headers {
    return over(minute, {'x-sqd-usage-state': 'within', ...override})
}

/** A logger, and every message it gets, in order. */
function watch() {
    let messages: (string | undefined)[] = []
    let log = new Logger((rec: LogRecord) => messages.push(rec.msg), 'sqd:test')
    return {log, messages}
}

describe('SlowdownNotice', () => {
    beforeEach(() => {
        vi.useFakeTimers({now: START})
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('warns once, then reminds every 10 minutes while the portal slows the streams', () => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        for (let minute = 0; minute < 10; minute++) {
            vi.setSystemTime(START + minute * MINUTE)
            notice.observe(over(minute))
        }
        expect(messages).toEqual([WARNING])

        vi.setSystemTime(START + 10 * MINUTE)
        notice.observe(over(10))
        vi.setSystemTime(START + 20 * MINUTE)
        notice.observe(over(20))
        expect(messages).toEqual([WARNING, REMINDER, REMINDER])
    })

    it('reports the return to full speed once, and warns at the next slowdown', () => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(over(0))
        notice.observe(within(1))
        notice.observe(within(2))
        notice.observe(over(3))

        expect(messages).toEqual([WARNING, RECOVERY, WARNING])
    })

    it('ignores a replica that still answers with the usage from before a change', () => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(within(0))
        notice.observe(over(2))
        notice.observe(within(1))
        notice.observe(over(2))
        expect(messages).toEqual([WARNING])

        notice.observe(within(9))
        notice.observe(over(8))
        notice.observe(over(9))
        expect(messages).toEqual([WARNING, RECOVERY])
    })

    it('compares with the newest usage seen, also when that usage changed nothing', () => {
        let slowed = watch()
        let slowedNotice = new SlowdownNotice(slowed.log)
        for (let answer of [over(0), over(10), within(5), over(10)]) slowedNotice.observe(answer)
        expect(slowed.messages).toEqual([WARNING])

        let atFullSpeed = watch()
        let fullSpeedNotice = new SlowdownNotice(atFullSpeed.log)
        for (let answer of [within(10), over(5), within(10)]) fullSpeedNotice.observe(answer)
        expect(atFullSpeed.messages).toEqual([])
    })

    it.each([
        ['a real-time response', over(0, {'x-sqd-data-source': 'real_time'})],
        ['a portal that does not enforce usage', headers({'x-sqd-data-source': 'network'})],
        ['an organization within its allowance', within(0)],
        ['an organization without an allowance', within(0, {'x-sqd-usage-state': 'unmetered'})],
        ['a plan that slows nothing', over(0, {'x-sqd-usage-floor-bytes-per-sec': undefined})],
        ['usage that the portal has not computed yet', over(0, {'x-sqd-usage-as-of': undefined})],
        ['a usage time that is not a date', over(0, {'x-sqd-usage-as-of': 'soon'})],
    ])('logs nothing for %s', (_, response) => {
        let {log, messages} = watch()

        new SlowdownNotice(log).observe(response)

        expect(messages).toEqual([])
    })

    describe('with real-time responses, which the portal does not slow', () => {
        function overInRealTime(minute: number): Headers {
            return over(minute, {'x-sqd-data-source': 'real_time'})
        }

        it('takes their usage into account, so an older answer does not undo it', () => {
            let {log, messages} = watch()
            let notice = new SlowdownNotice(log)

            for (let answer of [over(0), overInRealTime(10), within(5), over(10)]) notice.observe(answer)

            expect(messages).toEqual([WARNING])
        })

        it('warns at the first slowed response, also when its usage is not newer', () => {
            let {log, messages} = watch()
            let notice = new SlowdownNotice(log)

            notice.observe(overInRealTime(0))
            expect(messages).toEqual([])

            notice.observe(over(0))
            expect(messages).toEqual([WARNING])
        })

        it('does not report full speed when no stream was slowed', () => {
            let {log, messages} = watch()
            let notice = new SlowdownNotice(log)

            notice.observe(overInRealTime(0))
            notice.observe(within(1))

            expect(messages).toEqual([])
        })
    })
})

describe('PortalClient slowed by the portal', () => {
    /** A transport that answers each stream request with one block and the headers of a slowed stream. */
    function slowedHttp() {
        let http = new HttpClient({log: null})
        let userAgents: string[] = []
        ;(http as any).request = (_method: string, _url: string, options: any) => {
            userAgents.push(options.headers['User-Agent'])
            let number = options.json.fromBlock
            let line = JSON.stringify({header: {number, hash: `0x0${number}`, parentHash: '0x00'}})
            let body = (async function* () {
                yield new TextEncoder().encode(`${line}\n`)
            })()
            return Promise.resolve({status: 200, headers: over(0), body})
        }
        return {http, userAgents}
    }

    async function drain(portal: PortalClient): Promise<number[]> {
        let blocks: number[] = []
        for await (let batch of portal.getFinalizedStream({type: 'evm', fromBlock: 5, toBlock: 7})) {
            blocks.push(...batch.blocks.map((b) => b.header.number))
        }
        return blocks
    }

    // A data source opens a stream for each range, and each response reports the usage.
    it('warns once for all the streams of a client', async () => {
        let {log, messages} = watch()
        let portal = new PortalClient({url: 'http://localhost/datasets/test', http: slowedHttp().http, log})

        expect(await drain(portal)).toEqual([5, 6, 7])
        expect(await drain(portal)).toEqual([5, 6, 7])

        expect(messages).toEqual([WARNING])
    })

    it('names its version to the portal', async () => {
        let {http, userAgents} = slowedHttp()

        await drain(new PortalClient({url: 'http://localhost/datasets/test', http, log: null}))

        expect(userAgents[0]).toMatch(/^@subsquid\/portal-client:\d+\.\d+\.\d+\S* /)
    })
})
