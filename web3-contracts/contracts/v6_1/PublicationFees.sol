// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Calculation only. Bind category, parties, rates and amount to the signed publication at settlement.
library PublicationFees {
    uint16 internal constant MAX_RATE = 1_000;
    uint16 internal constant INITIAL_SELLER_RATE = 400;
    enum Category { Request, Sale, Donation }
    struct Rates { uint16 payer; uint16 seller; uint16 donor; uint16 beneficiary; }
    struct Quote { uint256 payerFee; uint256 publisherFee; uint256 total; uint256 net; uint256 treasury; }
    error InvalidRate();
    error InvalidAmount();

    function initial(uint16 payer, uint16 donor, uint16 beneficiary) internal pure returns (Rates memory rates) {
        rates = Rates(payer, INITIAL_SELLER_RATE, donor, beneficiary);
        validate(rates);
    }

    function validate(Rates memory r) internal pure {
        if (r.payer > MAX_RATE || r.seller > MAX_RATE ||
            r.donor > MAX_RATE || r.beneficiary > MAX_RATE) revert InvalidRate();
    }

    /// @dev Integer micro-BLUE. Round each fee down once per successful settlement.
    /// The caller must also enforce the active payment cap.
    function quote(Category category, uint256 amount, Rates memory r) internal pure returns (Quote memory q) {
        if (amount == 0 || amount > type(uint128).max) revert InvalidAmount();
        validate(r);
        uint16 payerRate = r.payer;
        uint16 publisherRate;
        if (category == Category.Sale) {
            publisherRate = r.seller;
        } else if (category == Category.Donation) {
            payerRate = r.donor;
            publisherRate = r.beneficiary;
        }
        // A uint128 principal times any permitted rate fits safely in uint256.
        q.payerFee = amount * payerRate / 10_000;
        q.publisherFee = amount * publisherRate / 10_000;
        q.total = amount + q.payerFee;
        q.net = amount - q.publisherFee;
        q.treasury = q.payerFee + q.publisherFee;
    }
}
