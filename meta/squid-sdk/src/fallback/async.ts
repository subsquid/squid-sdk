/**
 * A timeout of the fallback's own (see {@link withTimeout}), as opposed to one inside a source.
 * Recognised by its `name` (`isTimeoutError`).
 */
export class FallbackTimeout extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'FallbackTimeout'
    }
}

/**
 * Race `promise` against a `ms` timeout. On timeout the result rejects with `makeError()`; the
 * abandoned `promise` is silenced so its late settlement can't surface as an unhandled rejection,
 * and the timer is always cleared. `ms == null` disables the guard and returns `promise` unchanged,
 * deferring to the underlying operation's own timeout.
 *
 * `makeError` is a thunk so the error value is built only if the timeout actually fires, and so
 * callers can choose its class (see the capability probe). `onTimeout` runs when the timer fires,
 * synchronously, before the result rejects.
 */
export function withTimeout<T>(
    promise: Promise<T>,
    ms: number | null | undefined,
    makeError: () => unknown,
    onTimeout?: () => void,
): Promise<T> {
    if (ms == null) return promise

    promise.catch(() => {}) // an abandoned (timed-out) promise must not surface as unhandled
    let timer: ReturnType<typeof setTimeout>
    let timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            onTimeout?.()
            reject(makeError())
        }, ms)
    })

    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Fire-and-forget close of an async iterator. Closing a *stalled* source's stream must neither block
 * failover nor surface a late rejection: `return()` can itself hang on the same unresolved fetch, and
 * its rejection (if any) is swallowed. Never awaited by design.
 */
export function safeReturn(it: AsyncIterator<unknown>): void {
    try {
        it.return?.()?.then(
            () => {},
            () => {},
        )
    } catch {
        /* ignore */
    }
}

/** A timer as a promise, with a way to cancel it (so an abandoned race leaves no timer behind). */
export function delay(ms: number): {promise: Promise<void>; cancel: () => void} {
    let timer: ReturnType<typeof setTimeout>
    let promise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
    })

    return {promise, cancel: () => clearTimeout(timer)}
}

/**
 * A one-shot signal that reads race against. Unlike `Promise.race` with one long-lived promise, a
 * read that settles first leaves nothing attached to the signal: `Promise.race` keeps a reaction on
 * that promise for every read until it settles, and each reaction keeps the read's result (a
 * delivered batch, say) reachable, so a long stream would retain all of them.
 */
export class EndSignal<T> {
    #listeners = new Set<(value: T) => void>()
    #ended: {value: T} | undefined

    /** Reads still waiting on the signal. */
    get waiting(): number {
        return this.#listeners.size
    }

    /** End it: every waiting read, and every later one, resolves with `value`. */
    end(value: T): void {
        if (this.#ended != null) return
        this.#ended = {value}
        for (let listener of this.#listeners) listener(value)
        this.#listeners.clear()
    }

    /** `promise`, or the signal's value if it ends first. */
    race<R>(promise: Promise<R>): Promise<R | T> {
        if (this.#ended != null) {
            // Nobody waits on `promise` any more: its failure must not surface as unhandled.
            promise.then(
                () => {},
                () => {},
            )
            return Promise.resolve(this.#ended.value)
        }
        return new Promise<R | T>((resolve, reject) => {
            let listener = (value: T) => resolve(value)
            this.#listeners.add(listener)
            promise.then(
                (value) => {
                    this.#listeners.delete(listener)
                    resolve(value)
                },
                (error) => {
                    this.#listeners.delete(listener)
                    reject(error)
                },
            )
        })
    }
}
