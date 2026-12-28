import {Block as RawBlock} from '@subsquid/hyperliquid-fills-data'
import {parseBlockTime} from '@subsquid/hyperliquid-fills-normalization'
import {GatewayStream} from '@subsquid/hyperliquid-gateway-client'
import {createLogger} from '@subsquid/logger'
import {RpcClient} from '@subsquid/rpc-client'
import {DataSource} from '@subsquid/util-internal-data-source'
import {Block} from '@subsquid/util-internal-data-service'
import {assertValidity} from '@subsquid/util-internal-validation'
import {HyperliquidGatewayDataSource} from './data-source'
import {Mapping} from './mapping'


const log = createLogger('sqd:hyperliquid-data-service/data-source')


export interface DataSourceOptions {
    gatewayProxy: string
    gatewayBlockQueueSize?: number
    gatewaySubscriptionTimeout?: number
    gatewayStalenessThreshold?: number
    gatewayStalenessTimeout?: number
}


export function createGatewayStream(client: RpcClient, options: Omit<DataSourceOptions, 'gatewayProxy'>): GatewayStream<RawBlock> {
    return new GatewayStream<RawBlock>({
        client,
        subscribe: 'gateway_blockFillsSubscribe',
        notification: 'gateway_blockFillsNotification',
        unsubscribe: 'gateway_blockFillsUnsubscribe',
        parse: result => {
            assertValidity(RawBlock, result)
            return result
        },
        blockNumber: block => block.block_number,
        blockBufferSize: options.gatewayBlockQueueSize,
        subscriptionTimeout: options.gatewaySubscriptionTimeout,
        staleness: {
            threshold: options.gatewayStalenessThreshold ?? 60_000,
            timeout: options.gatewayStalenessTimeout ?? 60_000,
            blockTime: block => parseBlockTime(block.block_time)
        },
        log: createLogger('sqd:hyperliquid-data-service:gateway')
    })
}


export function createDataSource(options: DataSourceOptions): DataSource<Block> {
    let rpc = new RpcClient({
        url: options.gatewayProxy,
        requestTimeout: 10_000,
        retryAttempts: 5,
        log
    })
    let dataSource = new HyperliquidGatewayDataSource(createGatewayStream(rpc, options))
    return new Mapping(dataSource)
}
