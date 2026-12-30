// SPDX-License-Identifier: MIT
pragma solidity 0.8.9;

/**
 * @title IMorphoOracle
 * @notice Oracle interface read by Morpho Blue markets (IOracle in morpho-blue)
 */
interface IMorphoOracle {
    /**
     * @notice Returns the price of 1 base unit of collateral quoted in base
     * units of the loan token, scaled by 1e36
     * @dev For whole tokens, the price has
     * `36 + loan token decimals - collateral token decimals` decimals
     * @return The price scaled by 1e36
     */
    function price() external view returns (uint256);
}
