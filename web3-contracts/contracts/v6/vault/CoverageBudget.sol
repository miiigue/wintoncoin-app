// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Allocate the smallest gross amount guaranteed to settle a target even if
/// the Exchange fee is raised to its governance ceiling. Fragmenting fills
/// cannot lower the aggregate net because each individual fee rounds down.
library CoverageBudget {
    uint256 internal constant CEILING = 500;
    function gross(uint256 debt) internal pure returns (uint256) {
        return debt == 0 ? 0 : (debt - 1) * 10_000 / (10_000 - CEILING) + 1;
    }
    function net(uint256 reserved) internal pure returns (uint256) {
        return reserved - reserved * CEILING / 10_000;
    }
}
