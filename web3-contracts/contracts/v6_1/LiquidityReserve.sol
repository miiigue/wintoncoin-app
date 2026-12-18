// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../v6/exchange/ExchangeRouter.sol";

interface IReserveBlue is IERC20 {
    function exchange() external view returns (address);
    function riskRegistry() external view returns (address);
    function availableBalanceOf(address account) external view returns (uint256);
}

/// @notice Demo only. Accepts paired fee credits from the protocol. No mint,
/// burn, direct transfer, arbitrary execution or USDT withdrawal. A two-of-three
/// council can trade the reserve's unencumbered balances only via FIFO.
contract LiquidityReserve is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;
    ExchangeRouter public immutable router;
    ExchangeCustody public immutable custody;
    IReserveBlue public immutable blueToken;
    IERC20 public immutable usdt;

    error InvalidIntegration();
    error LockedOrInsufficient();
    error RenunciationDisabled();
    event BlueOffered(uint64 indexed orderId, uint128 amount);
    event BlueRequested(uint64 indexed orderId, uint128 amount);
    event CouncilConfigured(address[3] council);
    event Approved(bytes32 indexed action, address indexed member, uint48 expires);
    event Executed(bytes32 indexed action, address indexed member);
    event LimitsScheduled(uint128 blue, uint128 usdt, uint48 eta);
    event LimitsActivated(uint128 blue, uint128 usdt);
    event Paused(address indexed member);
    error Unauthorized();
    error AlreadyApproved();
    error NotReady();
    error LimitExceeded();
    error LiveOrder();

    struct Limits { uint128 blue; uint128 usdt; }
    struct Vote { address member; uint48 expires; }
    mapping(address => bool) public member;
    mapping(bytes32 => Vote) public votes;
    bool public configured;
    bool public paused = true;
    uint48 public eta;
    uint64 public lastOrder;
    uint64 public nonce;
    uint64 public periodEnd;
    Limits public limits;
    Limits public pending;
    Limits public spent;
    uint128 public constant MAX_DAILY = 100_000_000; // 100 Demo units, six decimals

    modifier onlyMember() {
        if (!member[msg.sender]) revert Unauthorized();
        _;
    }

    function configureCouncil(address[3] calldata members) external onlyOwner {
        if (configured) revert NotReady();
        for (uint256 i; i < members.length; ++i) {
            address who = members[i];
            if (who == address(0) || who == address(this) || member[who]) revert Unauthorized();
            member[who] = true;
        }
        configured = true;
        emit CouncilConfigured(members);
    }

    // Two distinct council transactions with identical calldata. Any completed
    // action, pause or activation invalidates all outstanding approvals.
    function _approved() private returns (bool) {
        bytes32 action = keccak256(abi.encode(nonce, msg.data));
        Vote memory vote = votes[action];
        if (vote.expires <= block.timestamp) {
            uint48 expires = uint48(block.timestamp + 1 hours);
            votes[action] = Vote(msg.sender, expires);
            emit Approved(action, msg.sender, expires);
            return false;
        }
        if (vote.member == msg.sender) revert AlreadyApproved();
        delete votes[action];
        ++nonce;
        emit Executed(action, msg.sender);
        return true;
    }

    function pause() external onlyMember {
        paused = true;
        ++nonce;
        delete pending;
        delete eta;
        emit Paused(msg.sender);
    }

    function proposeLimits(uint128 blue, uint128 stable) external onlyMember {
        if (blue > MAX_DAILY || stable > MAX_DAILY) revert LimitExceeded();
        if (!_approved()) return;
        pending = Limits(blue, stable);
        eta = uint48(block.timestamp + 48 hours);
        emit LimitsScheduled(blue, stable, eta);
    }

    function activateLimits() external {
        if (eta == 0 || block.timestamp < eta || _live()) revert NotReady();
        limits = pending;
        delete pending;
        delete eta;
        ++nonce;
        paused = false;
        emit LimitsActivated(limits.blue, limits.usdt);
    }

    function _live() private view returns (bool) {
        return lastOrder != 0 && router.book().order(lastOrder).remaining != 0;
    }

    constructor(address exchangeRouter) Ownable(msg.sender) {
        if (block.chainid != 11155420 && block.chainid != 1337 && block.chainid != 31337)
            revert InvalidIntegration();
        router = ExchangeRouter(exchangeRouter);
        custody = router.custody();
        blueToken = IReserveBlue(address(custody.blue()));
        usdt = custody.usdt();
        if (custody.router() != exchangeRouter || router.book().router() != exchangeRouter ||
            address(custody.config()) != address(router.config()) ||
            blueToken.exchange() != address(custody) ||
            blueToken.riskRegistry() != address(router.risk())) revert InvalidIntegration();
    }

    function offerBlue(uint128 amount) external onlyMember nonReentrant returns (uint64) {
        return _trade(amount, true);
    }

    function buyBlue(uint128 amount) external onlyMember nonReentrant returns (uint64) {
        return _trade(amount, false);
    }

    function _trade(uint128 amount, bool sell) private returns (uint64 orderId) {
        if (paused) revert NotReady();
        if (_live()) revert LiveOrder();
        if (amount < router.MIN_ORDER_AMOUNT() || amount > (sell ?
            blueToken.availableBalanceOf(address(this)) : usdt.balanceOf(address(this)))) revert LockedOrInsufficient();
        bool restart = block.timestamp >= periodEnd;
        uint256 total = uint256(amount) + (restart ? 0 : (sell ? spent.blue : spent.usdt));
        if (total > (sell ? limits.blue : limits.usdt)) revert LimitExceeded();
        if (!_approved()) return 0;
        if (restart) {
            delete spent;
            periodEnd = uint64(block.timestamp + 1 days);
        }
        if (sell) spent.blue = uint128(total);
        else spent.usdt = uint128(total);
        IERC20 token = sell ? IERC20(address(blueToken)) : usdt;
        token.forceApprove(address(custody), amount);
        orderId = router.createOrder(sell ? FifoOrderBook.Side.BLUE_FOR_USDT : FifoOrderBook.Side.USDT_FOR_BLUE, amount);
        lastOrder = orderId;
        if (token.allowance(address(this), address(custody)) != 0) revert InvalidIntegration();
        if (sell) emit BlueOffered(orderId, amount);
        else emit BlueRequested(orderId, amount);
    }

    // The router checks order ownership and returns refunds to msg.sender.
    function cancelOrder(uint64 orderId) external onlyMember nonReentrant {
        ++nonce;
        router.cancelOrder(orderId);
    }
    function claimPending(ExchangeCustody.Asset asset) external onlyMember nonReentrant { router.claimPending(asset); }
    function renounceOwnership() public pure override { revert RenunciationDisabled(); }
}
