import {HttpClient} from '@subsquid/http-client'
import {Logger, LogLevel, type LogRecord} from '@subsquid/logger'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {PortalClient} from './client'
import {SlowdownNotice} from './slowdown-notice'

const MINUTE = 60_000
const START = Date.parse('2026-12-16T12:00:00Z')

// The banner has the warning sign; the reminder is one plain line.
const WARNING = [LogLevel.WARN, expect.stringContaining('⚠️')]
const REMINDER = [LogLevel.WARN, expect.not.stringContaining('⚠️')]
const RECOVERY = [LogLevel.INFO, expect.any(String)]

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

/** A logger, and the level and text of every message it gets, in order. */
function watch() {
    let messages: [LogLevel, string | undefined][] = []
    let log = new Logger((rec: LogRecord) => messages.push([rec.level, rec.msg]), 'sqd:test')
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

    it('reports full speed when a plan change ends the slowdown over the allowance', () => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(over(0))
        notice.observe(over(1, {'x-sqd-usage-floor-bytes-per-sec': undefined}))

        expect(messages).toEqual([WARNING, RECOVERY])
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

    it('ignores a usage state that it does not know', () => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(over(0))
        notice.observe(over(1, {'x-sqd-usage-state': 'paused'}))
        notice.observe(over(1))

        expect(messages).toEqual([WARNING])
    })

    it.each([
        ['a real-time response', over(0, {'x-sqd-data-source': 'real_time'})],
        [
            'a real-time response that the portal does not pace',
            over(0, {'x-sqd-data-source': 'real_time', 'x-sqd-usage-paced-sources': 'network'}),
        ],
        ['a network response that the portal does not pace', over(0, {'x-sqd-usage-paced-sources': 'real_time'})],
        ['a response that names no source', over(0, {'x-sqd-data-source': undefined})],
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

    it('warns for a real-time response when the portal paces real-time data', () => {
        let {log, messages} = watch()

        new SlowdownNotice(log).observe(
            over(0, {'x-sqd-data-source': 'real_time', 'x-sqd-usage-paced-sources': 'network, real_time'}),
        )

        expect(messages).toEqual([WARNING])
    })

    it.each([
        {
            portalPaces: 'only the network',
            pacedSources: undefined,
            realTimeSpeed: 'full speed',
            reminderSays: 'historical blocks at reduced speed, real-time blocks at full speed',
        },
        {
            portalPaces: 'the network and real-time data',
            pacedSources: 'network, real_time',
            realTimeSpeed: 'reduced speed',
            reminderSays: 'historical and real-time blocks at reduced speed.',
        },
    ])(
        'gives the real-time speed when the portal paces $portalPaces',
        ({pacedSources, realTimeSpeed, reminderSays}) => {
            let {log, messages} = watch()
            let notice = new SlowdownNotice(log)

            notice.observe(over(0, {'x-sqd-usage-paced-sources': pacedSources}))
            vi.setSystemTime(START + 10 * MINUTE)
            notice.observe(over(10, {'x-sqd-usage-paced-sources': pacedSources}))

            let [[, banner], [, reminder]] = messages
            expect(banner).toMatch(new RegExp(`Real-time blocks: +${realTimeSpeed}`))
            expect(reminder).toContain(reminderSays)
        },
    )

    it.each([
        {reset: '2027-01-08T00:00:00Z', end: 'until the allowance resets on 2027-01-08 00:00 UTC or the plan changes'},
        {
            reset: '2027-01-08T03:30:00+02:00',
            end: 'until the allowance resets on 2027-01-08 01:30 UTC or the plan changes',
        },
        {
            reset: '2027-01-01T04:05:59Z',
            end: 'until the allowance resets on 2027-01-01 04:06 UTC or the plan changes',
        },
        {reset: undefined, end: 'until the allowance resets or the plan changes'},
        {reset: 'soon', end: 'until the allowance resets or the plan changes'},
    ])('says when the reduced speed ends for the reset time $reset', ({reset, end}) => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(over(0, {'x-sqd-usage-reset': reset}))
        vi.setSystemTime(START + 10 * MINUTE)
        notice.observe(over(10, {'x-sqd-usage-reset': reset}))

        let [[, banner], [, reminder]] = messages
        expect(banner).toContain(`The reduced speed lasts ${end}.`)
        expect(reminder).toContain(`The reduced speed lasts ${end}.`)
    })

    // A replica can answer with the usage of the period before, whose reset is already past.
    it.each([
        {resetAfterNewestUsage: 'before', reset: '2026-12-16T12:09:00Z'},
        {resetAfterNewestUsage: 'at', reset: '2026-12-16T12:10:00Z'},
    ])('gives no reset time that is $resetAfterNewestUsage the newest usage', ({reset}) => {
        let {log, messages} = watch()
        let notice = new SlowdownNotice(log)

        notice.observe(over(10, {'x-sqd-data-source': 'real_time', 'x-sqd-usage-reset': '2027-01-16T12:00:00Z'}))
        notice.observe(over(5, {'x-sqd-usage-reset': reset}))

        let [[, banner]] = messages
        expect(banner).toContain('The reduced speed lasts until the allowance resets or the plan changes.')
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
