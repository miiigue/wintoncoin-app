// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @dev One monotone issuance trace per extra duration. Each credit becomes
/// burnable at its key and exchangeable BASE later. No unlock transaction.
/// Spends in each lane consume its oldest remaining principal. These lots are
/// disjoint from the normal ParkingLedger, including after they unlock.
library TermBalances {
    using Checkpoints for Checkpoints.Trace208;
    uint48 internal constant BASE = 30 days;
    uint256 private constant LANES = 6;
    struct Lane { Checkpoints.Trace208 credits; uint208 spent; }
    struct Book { uint256 tracked; Lane[6] lanes; }

    error InvalidTerm();
    error RestrictedBalance();

    function credit(Book storage b, uint256 amount, uint256 start, uint256 release) internal {
        if (start <= block.timestamp || release != start + BASE) revert InvalidTerm();
        uint256 extra = start - block.timestamp;
        if (extra % BASE != 0 || extra > LANES * BASE) revert InvalidTerm();
        Lane storage lane = b.lanes[extra / BASE - 1];
        lane.credits.push(SafeCast.toUint48(start), SafeCast.toUint208(lane.credits.latest() + amount));
        b.tracked += amount;
    }

    function _unlocked(Lane storage lane, bool exchange) private view returns (uint208) {
        if (exchange && block.timestamp < BASE) return 0;
        uint48 cutoff = SafeCast.toUint48(exchange ? block.timestamp - BASE : block.timestamp);
        uint208 unlocked = lane.credits.upperLookupRecent(cutoff);
        // A burn may already have consumed more than the exchangeable prefix.
        return unlocked > lane.spent ? unlocked - lane.spent : 0;
    }

    function locked(Book storage b, bool exchange) internal view returns (uint256 remaining) {
        remaining = b.tracked;
        for (uint256 i; i < LANES && remaining != 0; ++i) {
            remaining -= _unlocked(b.lanes[i], exchange);
        }
    }

    function consume(Book storage b, uint256 amount, bool exchange) internal {
        if (amount > b.tracked) revert RestrictedBalance();
        b.tracked -= amount;
        for (uint256 i; i < LANES && amount != 0; ++i) {
            Lane storage lane = b.lanes[i];
            uint208 unlocked = _unlocked(lane, exchange);
            if (unlocked == 0) continue;
            uint208 take = amount < unlocked ? uint208(amount) : unlocked;
            lane.spent += take;
            amount -= take;
        }
        if (amount != 0) revert RestrictedBalance();
    }
}
