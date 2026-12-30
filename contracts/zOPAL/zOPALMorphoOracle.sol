// SPDX-License-Identifier: MIT
pragma solidity 0.8.9;

import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

import "../interfaces/IDataFeed.sol";
import "../interfaces/IMorphoOracle.sol";
import "../libraries/DecimalsCorrectionLibrary.sol";

/**
 * @title zOPALMorphoOracle
 * @notice Exposes the zOPAL PriceOracle price in the format a Morpho Blue
 * market reads, with zOPAL as collateral
 * @dev Read-only and immutable. The Morpho price has
 * `36 + loan token decimals - collateral token decimals` decimals, so 24 for
 * zOPAL (18) collateral and USDC (6) loan
 * @dev The feed price is used as the price of zOPAL in the loan token, which
 * assumes 1 loan token equals 1 unit of the feed's quote (USD). This matches
 * the vault's `stable` payment token handling
 */
contract zOPALMorphoOracle is IMorphoOracle {
    using DecimalsCorrectionLibrary for uint256;

    uint256 private constant MORPHO_PRICE_DECIMALS = 36;
    uint256 private constant MAX_TOKEN_DECIMALS = 36;

    /// @notice Existing zOPAL price feed
    IDataFeed public immutable dataFeed;
    /// @notice Collateral token of the Morpho market (zOPAL)
    address public immutable collateralToken;
    /// @notice Loan token of the Morpho market
    address public immutable loanToken;
    /// @notice Decimals of the value returned by `price()`
    uint256 public immutable priceDecimals;

    error InvalidAddress();
    error InvalidDecimals();
    error InvalidPrice();

    /**
     * @notice Binds this oracle to one feed and one market pair
     * @param _dataFeed Existing zOPAL PriceOracle
     * @param _collateralToken Collateral token of the market (zOPAL)
     * @param _loanToken Loan token of the market
     */
    constructor(address _dataFeed, address _collateralToken, address _loanToken) {
        if (
            _dataFeed == address(0) ||
            _collateralToken == address(0) ||
            _loanToken == address(0)
        ) revert InvalidAddress();

        // Reverts if the feed is not an IDataFeed, without requiring a fresh price
        IDataFeed(_dataFeed).getLastUpdateTimestamp();

        uint256 collateralDecimals = IERC20Metadata(_collateralToken)
            .decimals();
        uint256 loanDecimals = IERC20Metadata(_loanToken).decimals();
        if (
            collateralDecimals > MAX_TOKEN_DECIMALS ||
            loanDecimals > MAX_TOKEN_DECIMALS
        ) revert InvalidDecimals();

        dataFeed = IDataFeed(_dataFeed);
        collateralToken = _collateralToken;
        loanToken = _loanToken;
        priceDecimals =
            MORPHO_PRICE_DECIMALS +
            loanDecimals -
            collateralDecimals;
    }

    /**
     * @inheritdoc IMorphoOracle
     * @dev Reverts if the underlying feed reverts, for example on a stale price
     */
    function price() external view override returns (uint256) {
        uint256 morphoPrice = dataFeed.getDataInBase18().convertFromBase18(
            priceDecimals
        );
        if (morphoPrice == 0) revert InvalidPrice();

        return morphoPrice;
    }
}
