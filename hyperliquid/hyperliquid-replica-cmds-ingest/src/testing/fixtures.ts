import * as lz4 from 'lz4'


/**
 * A replica line as upstream writes it: `round` grows by 2, `parent_round` is the previous
 * block's round, and the top-level `height` is the block's position
 */
export function replicaLine(height: number, extra = ''): string {
    let round = height * 2
    return `{"abci_block":{"time":"2026-11-28T08:00:00.000","round":${round},"parent_round":${round - 2},` +
        `"proposer":"0x01","signed_action_bundles":[],"hardfork":{"version":1,"round":1}${extra}},` +
        `"resps":{"Full":[]},"height":${height}}`
}


export function replicaFile(first: number, last: number): Buffer {
    let lines = []
    for (let h = first; h <= last; h++) lines.push(replicaLine(h))
    return lz4.encode(Buffer.from(lines.join('\n') + '\n'))
}


/**
 * In-memory bucket: `files` maps `session/date/N.lz4` to content
 */
export class MemFs {
    constructor(public files: Map<string, Buffer> = new Map(), private root = '') {}

    cd(...path: string[]): MemFs {
        return new MemFs(this.files, this.join(...path))
    }

    abs(...path: string[]): string {
        return 'mem://' + this.join(...path)
    }

    async ls(...path: string[]): Promise<string[]> {
        let prefix = this.join(...path)
        prefix = prefix ? prefix + '/' : ''
        let names = new Set<string>()
        for (let key of this.files.keys()) {
            if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0])
        }
        return [...names].sort()
    }

    async readFile(path: string): Promise<Buffer> {
        let content = this.files.get(this.join(path))
        if (content == null) throw new Error(`NoSuchKey: ${path}`)
        return content
    }

    async readStream(path: string) {
        let {Readable} = await import('stream')
        return Readable.from([await this.readFile(path)])
    }

    async write(path: string, content: Buffer): Promise<void> {
        this.files.set(this.join(path), Buffer.from(content))
    }

    private join(...path: string[]): string {
        return [this.root, ...path].filter(p => p).join('/')
    }
}


/**
 * Files of `[session, date, first, last]`; file name = first - 1
 */
export function replicaFs(files: [string, string, number, number][]): MemFs {
    let fs = new MemFs()
    for (let [session, date, first, last] of files) {
        fs.files.set(`${session}/${date}/${first - 1}.lz4`, replicaFile(first, last))
    }
    return fs
}
