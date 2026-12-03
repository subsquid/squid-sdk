import {createHash} from 'crypto'
import * as lz4 from 'lz4'


export function* splitLines(data: Buffer): Iterable<string> {
    let start = 0
    for (let i = 0; i < data.length; i++) {
        if (data[i] === 10) {
            yield data.subarray(start, i).toString('utf-8')
            start = i + 1
        }
    }
    if (start < data.length) {
        yield data.subarray(start).toString('utf-8')
    }
}


/**
 * lz4 frame with the encoder defaults, which match upstream's files (FLG 0x64, BD 0x70)
 */
export function encodeLines(lines: string[]): Buffer {
    return lz4.encode(Buffer.from(lines.join('\n') + '\n'))
}


export function decodeLines(content: Uint8Array): string[] {
    return [...splitLines(lz4.decode(Buffer.from(content)))]
}


export function sha256(content: Uint8Array): string {
    return createHash('sha256').update(content).digest('hex')
}
