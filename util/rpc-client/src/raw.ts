/**
 * The text of `params.result` in a JSON-RPC notification frame, exactly as received, in any key
 * order and spacing. `text` must be valid JSON (it was parsed already). Returns `undefined` when
 * the frame has no `params.result`.
 *
 * The slice is copied, so keeping it does not keep the whole frame alive.
 */
export function extractNotificationResult(text: string): string | undefined {
    let params = findMember(text, skipWs(text, 0), 'params')
    if (params == null) return
    let result = findMember(text, params.start, 'result')
    if (result == null) return
    return Buffer.from(text.slice(result.start, result.end)).toString()
}


interface Span {
    start: number
    end: number
}


/**
 * The value of member `key` of the object at `pos`; the last one wins, as in `JSON.parse`
 */
function findMember(text: string, pos: number, key: string): Span | undefined {
    if (text[pos] !== '{') return
    let i = skipWs(text, pos + 1)
    if (text[i] === '}') return
    let found: Span | undefined
    while (true) {
        if (text[i] !== '"') return
        let keyEnd = skipString(text, i)
        if (keyEnd < 0) return
        let name = text.slice(i + 1, keyEnd - 1)
        if (name.includes('\\')) name = JSON.parse(text.slice(i, keyEnd))
        i = skipWs(text, keyEnd)
        if (text[i] !== ':') return
        let start = skipWs(text, i + 1)
        let end = skipValue(text, start)
        if (end < 0) return
        if (name === key) found = {start, end}
        i = skipWs(text, end)
        if (text[i] === ',') {
            i = skipWs(text, i + 1)
        } else {
            return text[i] === '}' ? found : undefined
        }
    }
}


function skipWs(text: string, i: number): number {
    while (i < text.length) {
        let c = text.charCodeAt(i)
        // space, \t, \n, \r
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break
        i += 1
    }
    return i
}


/**
 * `i` is at the opening quote; returns the index past the closing one, or -1
 */
function skipString(text: string, i: number): number {
    i += 1
    while (i < text.length) {
        let c = text.charCodeAt(i)
        if (c === 92) { // backslash
            i += 2
        } else if (c === 34) { // quote
            return i + 1
        } else {
            i += 1
        }
    }
    return -1
}


/**
 * Returns the index past the value at `i`, or -1
 */
function skipValue(text: string, i: number): number {
    let c = text[i]
    if (c === '"') return skipString(text, i)
    if (c === '{' || c === '[') {
        let depth = 0
        while (i < text.length) {
            let ch = text[i]
            if (ch === '"') {
                i = skipString(text, i)
                if (i < 0) return -1
                continue
            }
            if (ch === '{' || ch === '[') {
                depth += 1
            } else if (ch === '}' || ch === ']') {
                depth -= 1
                if (depth === 0) return i + 1
            }
            i += 1
        }
        return -1
    }
    let start = i
    while (i < text.length && !',}] \t\n\r'.includes(text[i])) i += 1
    return i > start ? i : -1
}
