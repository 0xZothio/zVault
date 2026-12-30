import { ethers } from 'hardhat'
import { DeployFunction } from 'hardhat-deploy/types'
import { HardhatRuntimeEnvironment } from 'hardhat/types'
import { DeploymentManager } from '../deployment-manager/DeploymentManager'
import { ConfigService } from '../services/ConfigService'
import { Logger } from '../utils/logger'

const DEPLOYMENT_NAME = 'zOPALMorphoOracle'
const LOCAL_NETWORKS = ['hardhat', 'localhost']

/** Native USDC per network. Other networks need MORPHO_LOAN_TOKEN. */
const USDC_ADDRESSES: Record<string, string> = {
    base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
}

/** True only when the deploy command explicitly passed this script's tag. */
function tagWasRequested(): boolean {
    const argv = process.argv
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        let value: string | undefined
        if (arg === '--tags') {
            value = argv[i + 1]
        } else if (arg.startsWith('--tags=')) {
            value = arg.slice('--tags='.length)
        }
        if (value?.split(',').map((tag) => tag.trim()).includes(DEPLOYMENT_NAME)) {
            return true
        }
    }
    return false
}

/**
 * Returns the Morpho market loan token.
 * MORPHO_LOAN_TOKEN overrides the default. On local networks a 6-decimal
 * mock USDC is deployed when no token is configured.
 */
async function resolveLoanToken(
    hre: HardhatRuntimeEnvironment,
    networkName: string
): Promise<string> {
    const fromEnv = process.env.MORPHO_LOAN_TOKEN
    if (fromEnv) {
        if (!ethers.isAddress(fromEnv)) {
            throw new Error(`MORPHO_LOAN_TOKEN is not an address: ${fromEnv}`)
        }
        const override = ethers.getAddress(fromEnv)
        const expected = USDC_ADDRESSES[networkName]
        if (!expected || override !== ethers.getAddress(expected)) {
            Logger.warning(
                'Loan token override is not the configured USDC',
                `${override}. This oracle prices zOPAL in USD and treats 1 loan token as 1 USD. Use it only for a USD stablecoin.`,
                1
            )
        }
        return override
    }

    if (USDC_ADDRESSES[networkName]) {
        return ethers.getAddress(USDC_ADDRESSES[networkName])
    }

    if (!LOCAL_NETWORKS.includes(networkName)) {
        throw new Error(
            `No loan token configured for ${networkName}. Set MORPHO_LOAN_TOKEN to a USD stablecoin.`
        )
    }

    const existing = await hre.deployments.getOrNull('MorphoMockUSDC')
    if (existing && (await hre.ethers.provider.getCode(existing.address)) !== '0x') {
        Logger.info('Using existing MorphoMockUSDC', existing.address)
        return existing.address
    }

    Logger.log('Deploying MorphoMockUSDC (6 decimals)', undefined, 1)
    const MockERC20 = await hre.ethers.getContractFactory('MockERC20')
    const token = await MockERC20.deploy('USD Coin', 'USDC', 6)
    await token.waitForDeployment()
    const address = await token.getAddress()

    await hre.deployments.save('MorphoMockUSDC', {
        abi: JSON.parse(MockERC20.interface.formatJson()),
        address,
        args: ['USD Coin', 'USDC', 6],
    })
    await ConfigService.getInstance().updateAddress(networkName, 'MorphoMockUSDC', address)
    Logger.success('MorphoMockUSDC deployed', address, 1)
    return address
}

async function hasCode(hre: HardhatRuntimeEnvironment, address: string | undefined): Promise<boolean> {
    if (!address) return false
    return (await hre.ethers.provider.getCode(address)) !== '0x'
}

/**
 * On a local network only, deploy the zOPAL stack when it is not already on
 * this chain. Live networks never deploy the existing stack from this script.
 */
async function ensureLocalStack(hre: HardhatRuntimeEnvironment): Promise<void> {
    if (!LOCAL_NETWORKS.includes(hre.network.name)) return

    const configService = ConfigService.getInstance()
    const config = await configService.loadConfig(hre.network.name)
    const stackReady =
        (await hasCode(hre, config.contractAddresses['PriceOracle'])) &&
        (await hasCode(hre, config.contractAddresses['zOPAL']))

    if (stackReady) return

    Logger.log('Local zOPAL stack missing, deploying fixtures for this run', undefined, 1)

    const [deployer] = await hre.ethers.getSigners()

    const MockERC20 = await hre.ethers.getContractFactory('MockERC20')
    const zopal = await MockERC20.deploy('zOPAL', 'zOPAL', 18)
    await zopal.waitForDeployment()
    const zopalAddress = await zopal.getAddress()

    const FunctionsAccessControl = await hre.ethers.getContractFactory('FunctionsAccessControl')
    const accessControl = await FunctionsAccessControl.deploy(deployer.address)
    await accessControl.waitForDeployment()
    await (await accessControl.grantPriceAdminRole(deployer.address)).wait()

    // Same parameters as deploy/02-deploy-price-oracle.ts
    const PriceOracle = await hre.ethers.getContractFactory('PriceOracle')
    const priceOracle = await PriceOracle.deploy(await accessControl.getAddress(), 4, 5, 108000)
    await priceOracle.waitForDeployment()
    await (await priceOracle.setPrice(10000)).wait()
    const priceOracleAddress = await priceOracle.getAddress()

    await hre.deployments.save('zOPAL', {
        abi: JSON.parse(MockERC20.interface.formatJson()),
        address: zopalAddress,
        args: ['zOPAL', 'zOPAL', 18],
    })
    await hre.deployments.save('PriceOracle', {
        abi: JSON.parse(PriceOracle.interface.formatJson()),
        address: priceOracleAddress,
        args: [await accessControl.getAddress(), 4, 5, 108000],
    })
    await configService.updateAddress(hre.network.name, 'zOPAL', zopalAddress)
    await configService.updateAddress(hre.network.name, 'PriceOracle', priceOracleAddress)
    Logger.success('Local fixtures deployed', `zOPAL ${zopalAddress}, PriceOracle ${priceOracleAddress}`, 1)
}

async function requireContract(hre: HardhatRuntimeEnvironment, label: string, address: string | undefined): Promise<string> {
    if (!address) {
        throw new Error(`${label} address is missing from config/deployed`)
    }
    if (!(await hasCode(hre, address))) {
        throw new Error(`${label} ${address} has no bytecode on ${hre.network.name}`)
    }
    return ethers.getAddress(address)
}

/**
 * Deploy zOPALMorphoOracle: reads the existing zOPAL PriceOracle and returns
 * the Morpho price for a market with zOPAL as collateral.
 *
 * Runs only when the zOPALMorphoOracle tag is passed explicitly.
 *
 * Usage:
 *   npx hardhat deploy --tags zOPALMorphoOracle --network base
 *   MORPHO_LOAN_TOKEN=0x... npx hardhat deploy --tags zOPALMorphoOracle --network base
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
    const { network } = hre

    await ensureLocalStack(hre)

    const deploymentManager = new DeploymentManager(network.name, hre)
    await deploymentManager.initialize()
    const config = await deploymentManager.getConfig()

    const dataFeedAddress = await requireContract(hre, 'PriceOracle', config.contractAddresses['PriceOracle'])
    const collateralToken = await requireContract(hre, 'zOPAL', config.contractAddresses['zOPAL'])
    const loanToken = await requireContract(hre, 'Loan token', await resolveLoanToken(hre, network.name))

    Logger.log('PriceOracle (dataFeed)', dataFeedAddress, 1)
    Logger.log('Collateral (zOPAL)', collateralToken, 1)
    Logger.log('Loan token', loanToken, 1)

    // The oracle is immutable, so a different market pair needs a new deployment.
    const existingAddress = config.contractAddresses[DEPLOYMENT_NAME]
    if (existingAddress && (await hasCode(hre, existingAddress))) {
        const existing = await hre.ethers.getContractAt(DEPLOYMENT_NAME, existingAddress)
        const samePair =
            (await existing.dataFeed()) === dataFeedAddress &&
            (await existing.collateralToken()) === collateralToken &&
            (await existing.loanToken()) === loanToken

        if (!samePair) {
            throw new Error(
                `${DEPLOYMENT_NAME} ${existingAddress} is bound to a different feed or pair. ` +
                'Deploy a new oracle for this market instead of reusing it.'
            )
        }

        Logger.deploymentSkipped(DEPLOYMENT_NAME, existingAddress)
        await logPrice(hre, existingAddress, dataFeedAddress)
        return true
    }

    const factory = await hre.ethers.getContractFactory(DEPLOYMENT_NAME)
    const [, oracleAddress] = await deploymentManager.deployContract(
        DEPLOYMENT_NAME,
        factory,
        [dataFeedAddress, collateralToken, loanToken]
    )

    await logPrice(hre, oracleAddress, dataFeedAddress)

    if (!LOCAL_NETWORKS.includes(network.name) && network.name !== 'virtual_mainnet') {
        try {
            Logger.log('Verifying on block explorer...', undefined, 1)
            await hre.run('verify:verify', {
                address: oracleAddress,
                constructorArguments: [dataFeedAddress, collateralToken, loanToken],
            })
            Logger.success(`${DEPLOYMENT_NAME} verified`, undefined, 1)
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error)
            if (message.includes('Already Verified') || message.includes('already verified')) {
                Logger.info(`${DEPLOYMENT_NAME} already verified`, undefined, 1)
            } else {
                Logger.warning(`${DEPLOYMENT_NAME} verification pending`, 'Verify manually later', 1)
            }
        }
    }

    Logger.deploymentSuccess(DEPLOYMENT_NAME, oracleAddress)
    return true
}

/** Checks the deployed price against the feed and prints it for the market. */
async function logPrice(hre: HardhatRuntimeEnvironment, oracleAddress: string, dataFeedAddress: string): Promise<void> {
    const oracle = await hre.ethers.getContractAt(DEPLOYMENT_NAME, oracleAddress)
    const feed = await hre.ethers.getContractAt('PriceOracle', dataFeedAddress)

    const priceDecimals = await oracle.priceDecimals()
    Logger.log('Morpho price decimals', priceDecimals.toString(), 1)

    try {
        const feedPrice = await feed.getDataInBase18()
        const morphoPrice = await oracle.price()
        const expected = priceDecimals >= 18n
            ? feedPrice * 10n ** (priceDecimals - 18n)
            : feedPrice / 10n ** (18n - priceDecimals)

        if (morphoPrice !== expected) {
            throw new Error(`price() ${morphoPrice} does not match feed price ${feedPrice}`)
        }

        Logger.success('price()', `${morphoPrice} (${ethers.formatUnits(morphoPrice, priceDecimals)} loan tokens per zOPAL)`, 1)
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('does not match')) throw error
        Logger.warning('price() reverted', 'The zOPAL price may be unset or stale. Morpho blocks borrows, withdrawals and liquidations until it reads a price.', 1)
    }
}

export default func
func.tags = [DEPLOYMENT_NAME]
func.id = 'deploy_zopal_morpho_oracle'
// No dependencies: a live run must never pull in and redeploy the zOPAL stack.
func.skip = async () => !tagWasRequested()
