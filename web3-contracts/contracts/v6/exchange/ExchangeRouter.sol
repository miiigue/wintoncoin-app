// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./FifoOrderBook.sol";
import "./ExchangeCustody.sol";
import "./ExchangeConfig.sol";
import "./AmortizationAdapter.sol";

interface IModeForExchange { function mode() external view returns (uint8); }
interface IRiskForExchange {
    function isKYCVerified(address account) external view returns (bool);
    function verificationPair(address first, address second) external view returns (bool, bool);
}
interface IOverdueProtectionV6 {
    function prepareCancellation(address user,uint64 orderId) external;
    function protectOverdue(address user,uint64 orderId) external;
    function previewReservedFill(address user, uint64 orderId, uint128 maximum)
        external view returns (uint128 gross, bool returnSurplus, bool covered);
    function automaticExchangeCollateral(address user) external view returns(bool);
}

/// @notice Single public mutation surface for the modular V6 exchange.
interface IInstitutionalReserve {
    function paused() external view returns (bool);
    function router() external view returns (address);
    function custody() external view returns (address);
    function blueToken() external view returns (address);
    function usdt() external view returns (address);
}
interface IReserveBinding { function bindExchangeReserve(address account) external; }

contract ExchangeRouter is ReentrancyGuard {
    address public reserve;
    event ReserveBound(address indexed account);

    function bindReserve(address account) external nonReentrant {
        if (msg.sender != config.owner() || reserve != address(0) || modes.mode() != PRELAUNCH_FROZEN ||
            account.code.length == 0 || custody.router() != address(this)) revert Unauthorized();
        IInstitutionalReserve candidate = IInstitutionalReserve(account);
        if (!candidate.paused() || candidate.router() != address(this) || candidate.custody() != address(custody) ||
            candidate.blueToken() != address(custody.blue()) || candidate.usdt() != address(custody.usdt()))
            revert InvalidDependency();
        reserve = account;
        IReserveBinding(address(custody.blue())).bindExchangeReserve(account);
        emit ReserveBound(account);
    }
    uint8 private constant NORMAL = 0;
    uint8 private constant PRELAUNCH_FROZEN = 1;
    uint128 public constant MIN_ORDER_AMOUNT = 1_000_000;
    IModeForExchange public immutable modes;
    IRiskForExchange public immutable risk;
    FifoOrderBook public immutable book;
    ExchangeCustody public immutable custody;
    ExchangeConfig public immutable config;
    AmortizationAdapter public immutable amortization;
    uint256 public blueCursor;
    uint256 public usdtCursor;

    event OrderOpened(uint64 indexed orderId, address indexed user, FifoOrderBook.Side side, uint128 amount);
    event OrdersMatched(uint64 indexed blueOrderId, uint64 indexed usdtOrderId, uint128 gross, uint128 fee);
    event OrderCancelled(uint64 indexed orderId, address indexed user, uint128 personalRefund, uint128 collateralRefund);
    event OrderSkipped(uint64 indexed orderId, address indexed user);
    event CollateralCoverageInsufficient(uint64 indexed orderId, address indexed user);
    error InvalidDependency(); error OperationsFrozen(); error ExitOnly(); error KycNotVerified();
    error InvalidAmount(); error Unauthorized(); error NoPendingRefund();

    constructor(address modeController, address riskRegistry, address orderBook, address exchangeCustody,
        address exchangeConfig, address amortizationAdapter) {
        if (modeController.code.length == 0 || riskRegistry.code.length == 0 || orderBook.code.length == 0 ||
            exchangeCustody.code.length == 0 || exchangeConfig.code.length == 0 || amortizationAdapter.code.length == 0)
            revert InvalidDependency();
        modes = IModeForExchange(modeController); risk = IRiskForExchange(riskRegistry);
        book = FifoOrderBook(orderBook); custody = ExchangeCustody(exchangeCustody);
        config = ExchangeConfig(exchangeConfig); amortization = AmortizationAdapter(amortizationAdapter);
    }

    function createOrder(FifoOrderBook.Side side, uint128 amount) external nonReentrant returns (uint64 id) {
        _normal(); _kyc(msg.sender); if (amount < MIN_ORDER_AMOUNT) revert InvalidAmount();
        ExchangeCustody.Asset asset = side == FifoOrderBook.Side.BLUE_FOR_USDT
            ? ExchangeCustody.Asset.BLUE : ExchangeCustody.Asset.USDT;
        custody.deposit(asset, msg.sender, amount);
        id = book.create(msg.sender, side, amount);
        if (side == FifoOrderBook.Side.USDT_FOR_BLUE) _protectOverdue(msg.sender,id);
        emit OrderOpened(id, msg.sender, side, amount);
    }

    /// @notice Opens a USDT order physically funded by the linked Vault but owned by the user.
    function createCollateralOrder(address user, uint128 amount) external nonReentrant returns (uint64 id) {
        _normal();
        if (msg.sender != amortization.vault()) revert Unauthorized();
        _kyc(user);
        if (amount < MIN_ORDER_AMOUNT) revert InvalidAmount();
        custody.deposit(ExchangeCustody.Asset.USDT, msg.sender, amount);
        id = book.create(user, FifoOrderBook.Side.USDT_FOR_BLUE, amount);
        emit OrderOpened(id, user, FifoOrderBook.Side.USDT_FOR_BLUE, amount);
    }

    /// @notice Matches only the earliest active order of each side within a bounded scan.
    function matchNext(uint256 maximumScanned) external nonReentrant returns (uint128 gross) {
        _normal(); if (maximumScanned == 0) revert InvalidAmount();
        (FifoOrderBook.MatchCandidate memory blueOrder,
            FifoOrderBook.MatchCandidate memory usdtOrder) = book.nextPair(blueCursor, usdtCursor, maximumScanned);
        if (blueOrder.id == 0 || usdtOrder.id == 0) {
            // Keep any active head and advance beyond scanned tombstones.
            blueCursor = blueOrder.index;
            usdtCursor = usdtOrder.index;
            return 0;
        }
        (bool blueVerified, bool usdtVerified) = risk.verificationPair(blueOrder.user, usdtOrder.user);
        if (blueOrder.user == reserve) blueVerified = _reserveTrading();
        if (usdtOrder.user == reserve) usdtVerified = _reserveTrading();
        if (!blueVerified) {
            book.suspend(blueOrder.id); blueCursor = blueOrder.index + 1;
            emit OrderSkipped(blueOrder.id, blueOrder.user); return 0;
        }
        if (!usdtVerified) {
            book.suspend(usdtOrder.id); usdtCursor = usdtOrder.index + 1;
            emit OrderSkipped(usdtOrder.id, usdtOrder.user); return 0;
        }
        _protectOverdue(usdtOrder.user,usdtOrder.id);
        gross = blueOrder.remaining < usdtOrder.remaining ? blueOrder.remaining : usdtOrder.remaining;
        (uint128 secured, address blueRecipient) = amortization.quote(usdtOrder.id, gross);
        bool returnSurplus;
        if (secured > 0) {
            bool covered;
            (gross, returnSurplus, covered) = IOverdueProtectionV6(blueRecipient)
                .previewReservedFill(usdtOrder.user, usdtOrder.id, secured);
            if (!covered) {
                book.suspend(usdtOrder.id); usdtCursor = usdtOrder.index + 1;
                emit CollateralCoverageInsufficient(usdtOrder.id, usdtOrder.user);
                emit OrderSkipped(usdtOrder.id, usdtOrder.user);
                return 0;
            }
            if (gross == 0) {
                if (!returnSurplus) revert InvalidAmount();
                _returnVaultSurplus(usdtOrder);
                return 0;
            }
        } else blueRecipient = usdtOrder.user;
        uint128 fee = uint128(uint256(gross) * config.feeBps() / 10_000);
        uint128 net = gross - fee;
        book.applyMatchedFill(blueOrder.id, usdtOrder.id, gross);
        if (gross == blueOrder.remaining) blueCursor = blueOrder.index + 1; else blueCursor = blueOrder.index;
        if (gross == usdtOrder.remaining) usdtCursor = usdtOrder.index + 1; else usdtCursor = usdtOrder.index;
        if (fee == 0) custody.settleMatchWithoutFees(blueOrder.user, blueRecipient, gross);
        else custody.settleMatch(blueOrder.user, blueRecipient, gross, net, net, fee, fee);
        if (secured > 0) amortization.consume(usdtOrder.id, gross, net);
        emit OrdersMatched(blueOrder.id, usdtOrder.id, gross, fee);
        if (returnSurplus) _returnVaultSurplus(usdtOrder);
    }

    function _returnVaultSurplus(FifoOrderBook.MatchCandidate memory order) private {
        (address owner, FifoOrderBook.Side side, uint128 amount) = book.cancel(order.id);
        (uint128 released, address recipient) = amortization.release(order.id, amount);
        if (owner != order.user || side != FifoOrderBook.Side.USDT_FOR_BLUE ||
            released != amount || recipient != amortization.vault()) revert InvalidDependency();
        custody.refund(ExchangeCustody.Asset.USDT, recipient, amount, false);
        usdtCursor = order.index + 1;
        emit OrderCancelled(order.id, owner, 0, amount);
    }

    function cancelOrder(uint64 orderId) external nonReentrant {
        _exitAllowed();
        FifoOrderBook.Order memory current = book.order(orderId);
        if (current.user != msg.sender) revert Unauthorized();
        if (msg.sender != reserve && current.side == FifoOrderBook.Side.USDT_FOR_BLUE && modes.mode() == NORMAL) {
            IOverdueProtectionV6 vault = IOverdueProtectionV6(amortization.vault());
            if (risk.isKYCVerified(msg.sender)) vault.prepareCancellation(msg.sender, orderId);
            else if (vault.automaticExchangeCollateral(msg.sender)) revert KycNotVerified();
        }
        else if (msg.sender != reserve && current.side == FifoOrderBook.Side.USDT_FOR_BLUE && IOverdueProtectionV6(amortization.vault()).automaticExchangeCollateral(msg.sender)) revert ExitOnly();
        (, FifoOrderBook.Side side, uint128 refundAmount) = book.cancel(orderId);
        uint128 collateralRefund; address vaultRecipient;
        if (side == FifoOrderBook.Side.USDT_FOR_BLUE) {
            (collateralRefund, vaultRecipient) = amortization.release(orderId, refundAmount);
            if (collateralRefund > 0) custody.refund(ExchangeCustody.Asset.USDT, vaultRecipient, collateralRefund, false);
        }
        uint128 personal = refundAmount - collateralRefund;
        if (personal > 0) {
            ExchangeCustody.Asset asset = side == FifoOrderBook.Side.BLUE_FOR_USDT
                ? ExchangeCustody.Asset.BLUE : ExchangeCustody.Asset.USDT;
            custody.refund(asset, msg.sender, personal, msg.sender != reserve && !risk.isKYCVerified(msg.sender));
        }
        emit OrderCancelled(orderId, msg.sender, personal, collateralRefund);
    }

    function claimPending(ExchangeCustody.Asset asset) external nonReentrant {
        _exitAllowed(); _kyc(msg.sender);
        uint128 amount = custody.pendingRefund(msg.sender, asset); if (amount == 0) revert NoPendingRefund();
        custody.releasePending(asset, msg.sender, msg.sender, amount);
    }
    function resumeOrder(uint64 orderId) external nonReentrant {
        _normal(); _kyc(msg.sender); FifoOrderBook.Order memory value = book.order(orderId);
        if (value.user != msg.sender) revert Unauthorized();
        if (value.side == FifoOrderBook.Side.USDT_FOR_BLUE) _protectOverdue(msg.sender,orderId);
        book.resume(orderId);
    }
    function claimFees() external nonReentrant { _normal(); custody.claimFees(); }
    function blueToken() external view returns (address) { return address(custody.blue()); }

    function _normal() private view { uint8 value = modes.mode(); if (value == PRELAUNCH_FROZEN) revert OperationsFrozen(); if (value != NORMAL) revert ExitOnly(); }
    function _exitAllowed() private view { if (modes.mode() == PRELAUNCH_FROZEN) revert OperationsFrozen(); }
    function _reserveTrading() private view returns (bool) {
        try IInstitutionalReserve(reserve).paused() returns (bool stopped) { return !stopped; }
        catch { return false; }
    }
    function _kyc(address user) private view {
        if (user == reserve ? !_reserveTrading() : !risk.isKYCVerified(user)) revert KycNotVerified();
    }
    function _protectOverdue(address user,uint64 orderId) private {
        if (user == reserve) return;
        address vaultAddress = amortization.vault();
        if (risk.isKYCVerified(user)) IOverdueProtectionV6(vaultAddress).protectOverdue(user,orderId);
        else if (IOverdueProtectionV6(vaultAddress).automaticExchangeCollateral(user)) revert KycNotVerified();
    }
}
