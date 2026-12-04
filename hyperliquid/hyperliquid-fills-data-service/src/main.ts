import {createLogger} from '@subsquid/logger'
import {runProgram} from '@subsquid/util-internal'
import {positiveInt} from '@subsquid/util-internal-commander'
import {Block, BlockStream, DataSource, runDataService, StreamRequest} from '@subsquid/util-internal-data-service'
import {waitForInterruption} from '@subsquid/util-internal-http-server'
import {Command} from 'commander'
import {DataSourceOptions} from './data-source/setup'
import {WorkerClient} from './data-source/worker-client'


const log = createLogger('sqd:hyperliquid-data-service')


runProgram(async () => {
    let program = new Command()
    program.description('Hot block data service for Hyperliquid fills')
    program.requiredOption('--gateway-proxy <url>', 'Hyperliquid gateway proxy URL')
    program.option('--gateway-block-queue-size <number>', 'Blocks buffered for a lagging consumer before the gateway subscription is reopened after them', positiveInt, 1000)
    program.option('--gateway-subscription-timeout <ms>', 'Max timeout of gateway subscription', positiveInt, 10000)
    program.option('--gateway-staleness-threshold <ms>', 'Block age above which the gateway subscription counts as stale', positiveInt, 60000)
    program.option('--gateway-staleness-timeout <ms>', 'How long a stale subscription may fail to catch up before it is reopened', positiveInt, 60000)
    program.option('--block-cache-size <number>', 'Max number of blocks to buffer', positiveInt, 1000)
    program.option('-p, --port <number>', 'Port to listen on', positiveInt, 3000)
    program.parse()

    let args = program.opts() as {
        gatewayProxy: string
        gatewayBlockQueueSize: number
        gatewaySubscriptionTimeout: number
        gatewayStalenessThreshold: number
        gatewayStalenessTimeout: number
        blockCacheSize: number
        port: number
    }

    let dataSourceOptions: DataSourceOptions = {
        gatewayProxy: args.gatewayProxy,
        gatewayBlockQueueSize: args.gatewayBlockQueueSize,
        gatewaySubscriptionTimeout: args.gatewaySubscriptionTimeout,
        gatewayStalenessThreshold: args.gatewayStalenessThreshold,
        gatewayStalenessTimeout: args.gatewayStalenessTimeout
    }

    let mainWorker = new WorkerClient(dataSourceOptions)
    let dataSource: DataSource<Block> = {
        getHead() {
            return mainWorker.getHead()
        },
        getFinalizedHead() {
            return mainWorker.getFinalizedHead()
        },
        async *getFinalizedStream(req: StreamRequest): BlockStream<Block> {
            let worker = new WorkerClient(dataSourceOptions)
            try {
                yield* worker.getFinalizedStream(req)
            } finally {
                worker.close()
            }
        },
        getStream(req: StreamRequest): BlockStream<Block> {
            return mainWorker.getStream(req)
        }
    }

    let service = await runDataService({
        source: dataSource,
        blockCacheSize: args.blockCacheSize,
        port: args.port
    })

    log.info(`listening on port ${service.port}`)

    return new Promise((resolve, reject) => {
        waitForInterruption(service).then(resolve, reject)
        // ingestion that fails before the first block is not restarted
        service.started.catch(reject)
    })
}, err => log.fatal(err))
