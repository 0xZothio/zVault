import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { ZOPALMorphoOracle__factory } from "../typechain-types";

const MAX_STALENESS = 259200; // 3 days
const INITIAL_PRICE = 1078105002186874054n; // ~1.0781 in base18

async function deployToken(symbol: string, decimals: number) {
    const factory = await ethers.getContractFactory("MockERC20");
    return factory.deploy(symbol, symbol, decimals);
}

async function deployMorphoOracle(feed: string, collateral: string, loan: string) {
    const [deployer] = await ethers.getSigners();
    return new ZOPALMorphoOracle__factory(deployer).deploy(feed, collateral, loan);
}

async function deployFixture() {
    const [admin] = await ethers.getSigners();

    const accessControlFactory = await ethers.getContractFactory("FunctionsAccessControl");
    const accessControl = await accessControlFactory.deploy(admin.address);
    await accessControl.grantPriceAdminRole(admin.address);

    const priceOracleFactory = await ethers.getContractFactory("PriceOracle");
    const priceOracle = await priceOracleFactory.deploy(
        await accessControl.getAddress(),
        18,
        10,
        MAX_STALENESS
    );

    const zopal = await deployToken("zOPAL", 18);
    const usdc = await deployToken("USDC", 6);

    const feedAddress = await priceOracle.getAddress();
    const zopalAddress = await zopal.getAddress();
    const usdcAddress = await usdc.getAddress();

    const morphoOracle = await deployMorphoOracle(feedAddress, zopalAddress, usdcAddress);

    return { priceOracle, morphoOracle, feedAddress, zopalAddress, usdcAddress };
}

describe("zOPALMorphoOracle", function () {
    describe("Deployment", function () {
        it("stores the feed, the pair and the Morpho decimals", async function () {
            const { morphoOracle, feedAddress, zopalAddress, usdcAddress } =
                await loadFixture(deployFixture);

            expect(await morphoOracle.dataFeed()).to.equal(feedAddress);
            expect(await morphoOracle.collateralToken()).to.equal(zopalAddress);
            expect(await morphoOracle.loanToken()).to.equal(usdcAddress);
            expect(await morphoOracle.priceDecimals()).to.equal(24);
        });

        it("exposes the Morpho IOracle price() selector", async function () {
            const { morphoOracle } = await loadFixture(deployFixture);
            expect(morphoOracle.interface.getFunction("price").selector).to.equal(
                "0xa035b1fe"
            );
        });

        it("reverts on a zero address", async function () {
            const { morphoOracle, feedAddress, zopalAddress, usdcAddress } =
                await loadFixture(deployFixture);

            for (const args of [
                [ethers.ZeroAddress, zopalAddress, usdcAddress],
                [feedAddress, ethers.ZeroAddress, usdcAddress],
                [feedAddress, zopalAddress, ethers.ZeroAddress],
            ] as [string, string, string][]) {
                await expect(deployMorphoOracle(...args)).to.be.revertedWithCustomError(
                    morphoOracle,
                    "InvalidAddress"
                );
            }
        });

        it("reverts if the feed does not implement IDataFeed", async function () {
            const { zopalAddress, usdcAddress } = await loadFixture(deployFixture);
            await expect(deployMorphoOracle(zopalAddress, zopalAddress, usdcAddress)).to
                .be.reverted;
        });

        it("reverts if token decimals exceed 36", async function () {
            const { morphoOracle, feedAddress, zopalAddress, usdcAddress } =
                await loadFixture(deployFixture);
            const odd = await (await deployToken("ODD", 37)).getAddress();

            await expect(
                deployMorphoOracle(feedAddress, odd, usdcAddress)
            ).to.be.revertedWithCustomError(morphoOracle, "InvalidDecimals");
            await expect(
                deployMorphoOracle(feedAddress, zopalAddress, odd)
            ).to.be.revertedWithCustomError(morphoOracle, "InvalidDecimals");
        });
    });

    describe("price()", function () {
        it("returns the zOPAL/USDC price with 24 decimals", async function () {
            const { priceOracle, morphoOracle } = await loadFixture(deployFixture);
            await priceOracle.setPrice(INITIAL_PRICE);

            expect(await morphoOracle.price()).to.equal(INITIAL_PRICE * 10n ** 6n);
        });

        it("values 100 zOPAL in USDC base units the way Morpho does", async function () {
            const { priceOracle, morphoOracle } = await loadFixture(deployFixture);
            await priceOracle.setPrice(ethers.parseUnits("1.05", 18));

            const collateral = ethers.parseUnits("100", 18);
            const value = (collateral * (await morphoOracle.price())) / 10n ** 36n;

            expect(value).to.equal(ethers.parseUnits("105", 6));
        });

        it("follows updates on the underlying oracle", async function () {
            const { priceOracle, morphoOracle } = await loadFixture(deployFixture);
            await priceOracle.setPrice(ethers.parseUnits("1", 18));
            await priceOracle.setPrice(ethers.parseUnits("1.001", 18));

            expect(await morphoOracle.price()).to.equal(ethers.parseUnits("1.001", 24));
        });

        it("scales for other loan token decimals", async function () {
            const { priceOracle, feedAddress, zopalAddress } =
                await loadFixture(deployFixture);
            await priceOracle.setPrice(INITIAL_PRICE);

            for (const loanDecimals of [0, 8, 18, 24]) {
                const loan = await (await deployToken("USD", loanDecimals)).getAddress();
                const oracle = await deployMorphoOracle(feedAddress, zopalAddress, loan);

                expect(await oracle.priceDecimals()).to.equal(18 + loanDecimals);
                expect(await oracle.price()).to.equal(
                    INITIAL_PRICE * 10n ** BigInt(loanDecimals)
                );
            }
        });

        it("reverts when the underlying price is not set", async function () {
            const { priceOracle, morphoOracle } = await loadFixture(deployFixture);
            await expect(morphoOracle.price()).to.be.revertedWithCustomError(
                priceOracle,
                "PriceNotSet"
            );
        });

        it("reverts when the underlying price is stale and recovers after an update", async function () {
            const { priceOracle, morphoOracle } = await loadFixture(deployFixture);
            await priceOracle.setPrice(INITIAL_PRICE);
            await time.increase(MAX_STALENESS + 1);

            await expect(morphoOracle.price()).to.be.revertedWithCustomError(
                priceOracle,
                "StalePrice"
            );

            await priceOracle.setPrice(INITIAL_PRICE);
            expect(await morphoOracle.price()).to.equal(INITIAL_PRICE * 10n ** 6n);
        });

        it("reverts when the price is zero or rounds down to zero", async function () {
            const { zopalAddress, usdcAddress } = await loadFixture(deployFixture);
            const mockFactory = await ethers.getContractFactory("MockDataFeed");
            const mock = await mockFactory.deploy(0);
            const mockAddress = await mock.getAddress();

            const oracle = await deployMorphoOracle(mockAddress, zopalAddress, usdcAddress);
            await expect(oracle.price()).to.be.revertedWithCustomError(
                oracle,
                "InvalidPrice"
            );

            // 36 + 0 - 24 = 12 decimals, so a tiny base18 price rounds to zero
            const collateral = await (await deployToken("C", 24)).getAddress();
            const loan = await (await deployToken("L", 0)).getAddress();
            const roundingOracle = await deployMorphoOracle(mockAddress, collateral, loan);
            await mock.setPrice(999999);
            await expect(roundingOracle.price()).to.be.revertedWithCustomError(
                roundingOracle,
                "InvalidPrice"
            );
        });
    });
});
