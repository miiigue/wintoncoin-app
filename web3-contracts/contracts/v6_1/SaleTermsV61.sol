// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/interfaces/IERC1271.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "../v6/core/PaymentEngine.sol";
import "./PublicationFees.sol";
import "./TermBalances.sol";

/// @notice Demo-only, disabled on deployment. External reservations are
/// attested by the authenticated settlement sender under the marketplace's
/// account lock. Never accept reservation values from a browser.
contract SaleTermsV61 is Ownable2Step, ReentrancyGuard {
    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 public constant TERM_TYPEHASH = keccak256(
        "TermSale(bytes32 saleId,address buyer,address seller,uint128 price,uint16 buyerFeeBps,uint16 sellerFeeBps,uint16 extraDays,uint48 baseDuration,uint256 deadline,bytes32 agreementHash,uint256 policyVersion)"
    );
    uint256 public constant MAX_OPEN = 32;
    bytes32 public constant SALE_TYPEHASH = keccak256("SaleSplit(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)");
    struct SaleSplit { uint256 blueAmount; bytes32 payerStateHash; bytes32 termsHash; }
    PaymentEngine public immutable engine;
    ICommitmentLedgerV6 public immutable ledger;
    bool public enabled;
    uint16 public sellerFeeBps = PublicationFees.INITIAL_SELLER_RATE;
    uint16 public stepBps = 200;
    uint16 public ceilingBps = 2000;
    address public reserve;
    bool public routeToReserve;
    uint16 public capBps = 10_000;
    uint256 public policyVersion;
    address public settler;

    struct TermSale {
        bytes32 saleId;
        address buyer;
        address seller;
        uint128 price;
        uint16 buyerFeeBps;
        uint16 sellerFeeBps;
        uint16 extraDays;
        uint48 baseDuration;
        uint256 deadline;
        bytes32 agreementHash;
        uint256 policyVersion;
    }
    struct Policy {
        address settler; uint16 fee; uint16 cap; uint48 eta;
        address reserve; uint16 step; uint16 ceiling; bool route;
    }
    struct Lot { uint256 total; uint256 parkingAt; }
    Policy public pending;
    mapping(bytes32 => bool) public consumed;
    mapping(uint256 => Lot) public termLot;
    mapping(address => uint256[]) private _open;

    event TermSaleSettled(bytes32 indexed saleId, address indexed buyer, address indexed seller,
        uint256 lotId, uint256 total, uint256 sellerNet, uint256 buyerFee, uint256 sellerFee,
        uint256 parkingAt, uint256 dueAt, bytes32 digest);
    event PolicyProposed(address indexed settler, uint16 fee, uint16 cap, uint48 eta);
    event PolicyActivated(uint256 indexed version, address indexed settler, uint16 fee, uint16 cap);
    event TermPricingProposed(uint16 step, uint16 ceiling, address indexed reserve, bool route);
    event TermPricingActivated(uint256 indexed version, uint16 step, uint16 ceiling, address indexed reserve, bool route);
    event TermFeeDistributed(bytes32 indexed saleId, address indexed destination, uint256 amount, uint16 extraBps);
    event SellerFeeDistributed(bytes32 indexed saleId, address indexed destination, uint256 amount);
    event SaleSettled(bytes32 indexed saleId, address indexed buyer, address indexed seller,
        uint256 lotId, uint256 total, uint256 sellerNet, uint256 buyerFee, uint256 sellerFee,
        uint256 blueAmount, bytes32 digest);
    event Suspended(uint256 indexed version);
    error InvalidPolicy();
    error Closed();
    error InvalidSale();
    error InvalidConsent();
    error CapacityExceeded();
    error TooManyLots();

    constructor(PaymentEngine paymentEngine) Ownable(msg.sender) {
        if (block.chainid != 11155420 && block.chainid != 1337 && block.chainid != 31337) revert Closed();
        engine = paymentEngine;
        ledger = paymentEngine.ledger();
    }

    function proposePolicy(address sender, uint16 fee, uint16 cap) external onlyOwner {
        proposeTermPolicy(sender, fee, cap, stepBps, ceilingBps, reserve, routeToReserve);
    }

    function proposeTermPolicy(address sender, uint16 fee, uint16 cap, uint16 step, uint16 ceiling,
                               address destination, bool route) public onlyOwner {
        if (sender == address(0) || fee > PublicationFees.MAX_RATE || cap > 10_000 || cap == 0)
            revert InvalidPolicy();
        if (step > ceiling || ceiling > 2000 || (route && destination == address(0))) revert InvalidPolicy();
        if (destination != address(0) && (destination.code.length == 0 || destination == engine.treasury()
            || destination == address(this) || destination == address(engine) || destination == sender
            || destination == address(engine.blue()) || destination == address(engine.red()))) revert InvalidPolicy();
        uint48 eta = uint48(block.timestamp + 48 hours);
        pending = Policy(sender, fee, cap, eta, destination, step, ceiling, route);
        emit TermPricingProposed(step, ceiling, destination, route);
        emit PolicyProposed(sender, fee, cap, eta);
    }

    function activatePolicy() external onlyOwner {
        Policy memory next = pending;
        if (next.eta == 0 || block.timestamp < next.eta || block.timestamp > next.eta + 7 days ||
            address(engine.termSales()) != address(this) || !engine.linkedTreasury()) revert InvalidPolicy();
        delete pending;
        settler = next.settler;
        sellerFeeBps = next.fee;
        capBps = next.cap;
        reserve = next.reserve;
        stepBps = next.step;
        ceilingBps = next.ceiling;
        routeToReserve = next.route;
        if (next.route && reserve.code.length == 0) revert InvalidPolicy();
        enabled = true;
        emit PolicyActivated(++policyVersion, settler, sellerFeeBps, capBps);
        emit TermPricingActivated(policyVersion, stepBps, ceilingBps, reserve, routeToReserve);
    }

    function suspend() external onlyOwner {
        delete pending;
        enabled = false;
        emit Suspended(++policyVersion);
    }

    function digest(TermSale calldata sale) public view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("WintonTermSale"),
            keccak256("6.1"), block.chainid, address(this)));
        return keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(TERM_TYPEHASH, sale))));
    }

    function _valid(address signer, bytes32 proof, bytes calldata signature) private view returns (bool) {
        if (signer.code.length == 0) {
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(proof, signature);
            return err == ECDSA.RecoverError.NoError && recovered == signer;
        }
        try IERC1271(signer).isValidSignature(proof, signature) returns (bytes4 result) {
            return result == IERC1271.isValidSignature.selector;
        } catch { return false; }
    }

    function _releaseThrough(address buyer) private view returns (uint256) {
        (uint256 covered,) = engine.maturedCoverage(buyer);
        return covered != 0 && covered == ledger.matured(buyer) ? block.timestamp : 0;
    }

    function _exposure(address buyer, uint256 id, uint256 releaseThrough) private view returns (uint256) {
        Lot storage lot = termLot[id];
        if (block.timestamp < lot.parkingAt) return lot.total;
        if (lot.parkingAt + TermBalances.BASE <= releaseThrough) return 0;
        (,uint256 amount,,,) = ledger.lot(buyer, id);
        return amount;
    }

    function termUsed(address buyer) public view returns (uint256 used) {
        uint256[] storage ids = _open[buyer];
        uint256 releaseThrough = _releaseThrough(buyer);
        for (uint256 i; i < ids.length; ++i) used += _exposure(buyer, ids[i], releaseThrough);
    }

    function activeLots(address buyer) external view returns (uint256[] memory ids) {
        uint256[] storage current = _open[buyer];
        uint256[] memory tmp = new uint256[](current.length);
        uint256 releaseThrough = _releaseThrough(buyer);
        uint256 n;
        for (uint256 i; i < current.length; ++i) {
            if (_exposure(buyer, current[i], releaseThrough) != 0) tmp[n++] = current[i];
        }
        ids = new uint256[](n);
        for (uint256 i; i < n; ++i) ids[i] = tmp[i];
    }

    function _prune(address buyer) private returns (uint256 used) {
        uint256[] storage ids = _open[buyer];
        for (uint256 i = ids.length; i != 0;) {
            --i;
            // processTermSale atomically pins complete matured coverage or
            // reverts the whole operation, including these removals.
            uint256 exposure = _exposure(buyer, ids[i], block.timestamp);
            if (exposure == 0) {
                ids[i] = ids[ids.length - 1];
                ids.pop();
            } else used += exposure;
        }
        if (ids.length >= MAX_OPEN) revert TooManyLots();
    }

    function extraRate(uint16 extraDays) public view returns (uint16) {
        if (extraDays < 30 || extraDays > 180 || extraDays % 30 != 0) revert InvalidSale();
        return uint16(Math.min(stepBps * (extraDays / 30), ceilingBps));
    }

    function quote(TermSale calldata sale) public view returns (PublicationFees.Quote memory q) {
        IProtocolConfigV6.Config memory active = engine.config().activeConfig();
        uint16 extra = sale.extraDays == 0 ? 0 : extraRate(sale.extraDays);
        if (!enabled || sale.policyVersion != policyVersion || sale.buyerFeeBps != active.commissionBps + extra ||
            sale.sellerFeeBps != sellerFeeBps || sale.baseDuration != TermBalances.BASE ||
            sale.baseDuration != active.commitmentDuration) revert InvalidPolicy();
        if (sale.buyer == sale.seller || sale.buyer == address(0) || sale.seller == address(0) ||
            sale.saleId == 0 || sale.agreementHash == 0 || consumed[sale.saleId] ||
            sale.buyer == reserve || sale.seller == reserve ||
            sale.price > active.maxPayment || block.timestamp > sale.deadline) revert InvalidSale();
        q = PublicationFees.quote(PublicationFees.Category.Sale, sale.price,
            PublicationFees.Rates(active.commissionBps, sellerFeeBps, 0, 0));
        uint256 additional = uint256(sale.price) * extra / 10_000;
        q.total += additional;
        q.payerFee += additional;
        q.treasury = routeToReserve ? q.payerFee : q.payerFee + q.publisherFee;
    }

    function _sellerDestination() private view returns (address destination) {
        destination = routeToReserve ? reserve : engine.treasury();
        if (destination.code.length == 0) revert InvalidPolicy();
    }

    function saleAgreement(SaleSplit calldata split) public pure returns (bytes32) {
        return keccak256(abi.encode(SALE_TYPEHASH, split));
    }

    /// @dev Ordinary sales use normal parking, FIFO and mixed-payment rules.
    /// The same saleId cannot also settle as a term sale.
    function settleSale(TermSale calldata sale, bytes calldata buyerSignature, bytes calldata sellerSignature,
                        SaleSplit calldata split, uint256 reservedBase)
        external nonReentrant returns (uint256 lotId)
    {
        if (!enabled || msg.sender != settler) revert Closed();
        if (sale.extraDays != 0 || split.termsHash == 0 || sale.agreementHash != saleAgreement(split))
            revert InvalidSale();
        if (engine.paymentStateHash(sale.buyer) != split.payerStateHash) revert InvalidConsent();
        PublicationFees.Quote memory q = quote(sale);
        bytes32 proof = digest(sale);
        if (!_valid(sale.buyer, proof, buyerSignature) ||
            !_valid(sale.seller, proof, sellerSignature)) revert InvalidConsent();
        consumed[sale.saleId] = true;
        lotId = _executeSale(sale, split.blueAmount, reservedBase, q, proof);
    }

    function _executeSale(TermSale calldata sale, uint256 blueAmount, uint256 reservedBase,
                          PublicationFees.Quote memory q, bytes32 proof) private returns (uint256 id) {
        address destination = _sellerDestination();
        id = engine.processSale(sale.buyer, sale.seller, sale.price, blueAmount, q.publisherFee, reservedBase, destination);
        emit SellerFeeDistributed(sale.saleId, destination, q.publisherFee);
        emit SaleSettled(sale.saleId, sale.buyer, sale.seller, id, q.total, q.net,
            q.payerFee, q.publisherFee, blueAmount, proof);
    }

    /// @param reservedBase All other outstanding base reservations, including reservedTerm.
    /// @param reservedTerm Subset of reservedBase arising from other term purchases.
    function settle(TermSale calldata sale, bytes calldata buyerSignature, bytes calldata sellerSignature,
                    uint256 reservedBase, uint256 reservedTerm)
        external nonReentrant returns (uint256 lotId)
    {
        if (!enabled || msg.sender != settler) revert Closed();
        if (sale.extraDays == 0) revert InvalidSale();
        PublicationFees.Quote memory q = quote(sale);
        bytes32 proof = digest(sale);
        if (!_valid(sale.buyer, proof, buyerSignature) ||
            !_valid(sale.seller, proof, sellerSignature)) revert InvalidConsent();
        uint256 limit = engine.risk().creditLimit(sale.buyer);
        if (reservedTerm > reservedBase || engine.uncoveredOutstanding(sale.buyer) + q.total + reservedBase > limit ||
            _prune(sale.buyer) + q.total + reservedTerm > Math.mulDiv(limit, capBps, 10_000)) revert CapacityExceeded();
        consumed[sale.saleId] = true;
        lotId = _execute(sale, q, proof);
    }

    function _execute(TermSale calldata sale, PublicationFees.Quote memory q, bytes32 proof)
        private returns (uint256 id)
    {
        uint256 start = block.timestamp + uint256(sale.extraDays) * 1 days;
        {
            uint16 extra = extraRate(sale.extraDays);
            address destination = _sellerDestination();
            id = engine.processTermSale(sale.buyer, sale.seller, sale.price, q.publisherFee, start, extra, destination);
            emit SellerFeeDistributed(sale.saleId, destination, q.publisherFee);
            emit TermFeeDistributed(sale.saleId, engine.treasury(), uint256(sale.price) * extra / 10_000, extra);
        }
        _open[sale.buyer].push(id);
        termLot[id] = Lot(q.total, start);
        emit TermSaleSettled(sale.saleId, sale.buyer, sale.seller, id, q.total, q.net,
            q.payerFee, q.publisherFee, start, start + sale.baseDuration, proof);
    }

    function renounceOwnership() public pure override { revert InvalidPolicy(); }
}
