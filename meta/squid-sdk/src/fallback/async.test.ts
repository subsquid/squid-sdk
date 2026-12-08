import {describe, expect, it, vi} from 'vitest'

import {EndSignal, FallbackTimeout, safeReturn, withTimeout} from './async'
import {classifyError, isTimeoutError, isTransientError} from './diagnostics'

describe('withTimeout', () => {
    it('runs onTimeout when the timer fires, before the result rejects', async () => {
        let order: string[] = []
        let result = withTimeout(
            new Promise<number>(() => {}),
            5,
            () => {
                order.push('error')
                return new Error('timed out')
            },
            () => order.push('onTimeout'),
        )
        await result.catch(() => order.push('rejected'))
        expect(order).toEqual(['onTimeout', 'error', 'rejected'])
    })

    it('does not run onTimeout when the promise settles first', async () => {
        let onTimeout = vi.fn()
        await expect(withTimeout(Promise.resolve(1), 1000, () => new Error('x'), onTimeout)).resolves.toBe(1)
        expect(onTimeout).not.toHaveBeenCalled()
    })

    it('resolves with the promise value when it settles before the timeout', async () => {
        let makeError = vi.fn(() => new Error('should not build'))
        await expect(withTimeout(Promise.resolve(42), 1000, makeError)).resolves.toBe(42)
        expect(makeError).not.toHaveBeenCalled() // thunk only runs on a real timeout
    })

    it('rejects with makeError() when the promise outlasts the timeout', async () => {
        let never = new Promise<number>(() => {})
        await expect(withTimeout(never, 5, () => new Error('timed out'))).rejects.toThrow('timed out')
    })

    it('carries an arbitrary rejection value from makeError (not just Error)', async () => {
        let never = new Promise<number>(() => {})
        await expect(withTimeout(never, 5, () => ({reason: 'timeout'}))).rejects.toEqual({reason: 'timeout'})
    })

    it('returns the promise unchanged when ms is null (guard disabled)', async () => {
        let p = Promise.resolve('x')
        expect(withTimeout(p, null, () => new Error('nope'))).toBe(p)
        await expect(p).resolves.toBe('x')
    })

    it('does not surface the abandoned promise as an unhandled rejection after a timeout', async () => {
        let rejectLate!: (e: unknown) => void
        let slow = new Promise<number>((_res, rej) => {
            rejectLate = rej
        })
        await expect(withTimeout(slow, 5, () => new Error('timed out'))).rejects.toThrow('timed out')
        // The lost race's promise rejects *after* the timeout — must be silently swallowed.
        rejectLate(new Error('late'))
        await new Promise((r) => setTimeout(r, 10))
    })
})

describe('safeReturn', () => {
    it('closes an iterator by calling return()', () => {
        let ret = vi.fn(async () => ({value: undefined, done: true as const}))
        safeReturn({next: async () => ({value: undefined, done: true}), return: ret} as any)
        expect(ret).toHaveBeenCalledOnce()
    })

    it('swallows a rejecting return() without throwing', async () => {
        let it = {next: async () => ({value: undefined, done: true}), return: async () => Promise.reject(new Error('hang'))}
        expect(() => safeReturn(it as any)).not.toThrow()
        await new Promise((r) => setTimeout(r, 10)) // no unhandled rejection surfaces
    })

    it('tolerates an iterator without a return() method', () => {
        expect(() => safeReturn({next: async () => ({value: undefined, done: true})} as any)).not.toThrow()
    })
})

describe('EndSignal', () => {
    it('keeps nothing attached for reads that settled before it ended', async () => {
        let signal = new EndSignal<'ended'>()
        for (let k = 0; k < 1000; k++) expect(await signal.race(Promise.resolve(k))).toBe(k)
        await expect(signal.race(Promise.reject(new Error('boom')))).rejects.toThrow('boom')
        expect(signal.waiting).toBe(0)
    })

    it('resolves a waiting read, and every later one, once it ends', async () => {
        let signal = new EndSignal<'ended'>()
        let waiting = signal.race(new Promise<number>(() => {}))
        expect(signal.waiting).toBe(1)
        signal.end('ended')
        expect(await waiting).toBe('ended')
        expect(await signal.race(Promise.resolve(1))).toBe('ended')
        expect(signal.waiting).toBe(0)
    })
})

describe('EndSignal, once ended', () => {
    it('leaves no rejection of a later read unhandled', async () => {
        let unhandled: unknown[] = []
        let onUnhandled = (e: unknown) => unhandled.push(e)
        process.on('unhandledRejection', onUnhandled)
        try {
            let signal = new EndSignal<'ended'>()
            signal.end('ended')
            let late = new Promise<number>((_, reject) => setTimeout(() => reject(new Error('late')), 5))
            expect(await signal.race(late)).toBe('ended')
            await new Promise((r) => setTimeout(r, 20))
            expect(unhandled).toEqual([])
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    })
})

describe('FallbackTimeout', () => {
    it('is a timeout by its name, whatever its message says', () => {
        let e = new FallbackTimeout('head poll gave up')
        expect(e).toBeInstanceOf(Error)
        expect(isTimeoutError(e)).toBe(true)
        expect(isTransientError(e)).toBe(false)
        expect(classifyError('liveness', e).reason).toBe('timeout')
    })
})
