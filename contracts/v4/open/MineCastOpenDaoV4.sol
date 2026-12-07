// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MineCastOpenStakingV4} from "./MineCastOpenStakingV4.sol";
import {MineCastCalendar} from "../../v3/MineCastCalendar.sol";
import {IMineCastStakingV4} from "../IMineCastV4.sol";
import {TokenCastOpenV4} from "./TokenCastOpenV4.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IMonthlyMiningV4 {
    function monthFinalized(uint256 month) external view returns (bool);
    function totalClaimedByMonth(uint256 month) external view returns (uint256);
    function claimedByMonth(uint256 month, address miner) external view returns (uint256);
    function finalizeMonth(uint256 nextMonthStart) external;
}

/// @notice Community treasury. Tokens leave it only through two fixed monthly actions decided by stake vote:
///         odd-month airdrop of 10% of the free balance to prior-month miners (never more than they mined that
///         month), even-month burn of 5% of it. No address, Governor or timelock can spend it.
///         Airdrops go only to miners who held at least a third of that month's mining staked when the
///         round opened; unclaimed and ineligible shares return to the treasury after the claim window.
contract MineCastOpenDaoV4 is ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant VOTE_PERIOD = 7 days;
    uint256 public constant TIMELOCK = 72 hours;
    uint256 public constant AIRDROP_WINDOW = 90 days;
    uint256 public constant AIRDROP_BPS = 1000;
    uint256 public constant BURN_BPS = 500;
    TokenCastOpenV4 public immutable token;
    IMineCastStakingV4 public immutable staking;

    struct Round {
        uint64 snapshotTime;
        uint64 voteEnd;
        uint64 claimEnd;
        bool airdrop;
        bool settled;
        address mining;
        uint256 miningMonth;
        uint256 mined;
        uint256 budget;
        uint256 remaining;
        uint256 yes;
        uint256 no;
        uint64 eligibleAt; // airdrop stake is read here: the last second of the 16th, before any round can open
    }
    uint256 public reserved;
    mapping(uint256 month => Round) public rounds;
    mapping(uint256 month => mapping(address => bool)) public voted;
    mapping(uint256 month => mapping(address => bool)) public collected;

    error InvalidRound();
    error InvalidVote();
    error NothingToClaim();
    error NotEligible();
    event Opened(uint256 indexed month, uint256 miningMonth, bool airdrop, uint256 budget, uint256 snapshotTime);
    event VoteCast(uint256 indexed month, address indexed voter, bool yes, uint256 weight);
    event Settled(uint256 indexed month, bool passed);
    event AirdropClaimed(uint256 indexed month, address indexed miner, uint256 amount);
    event ReserveReleased(uint256 indexed month, uint256 amount);

    constructor(TokenCastOpenV4 token_, IMineCastStakingV4 staking_) {
        if (address(staking_.token()) != address(token_)) revert InvalidRound();
        token = token_;
        staking = staking_;
    }

    /// @notice Permissionless monthly vote; odd months air to prior-month miners, even months burn.
    /// @dev Opens once the prior month's mining ledger is final (day 17 with 7-day claims).
    function openMonthlyVote() external nonReentrant returns (uint256 month) {
        (uint256 year, uint256 number, uint256 date) = MineCastCalendar.yearMonthDay(block.timestamp);
        month = year * 100 + number;
        Round storage r = rounds[month];
        if (date < 17 || date > 28 || r.voteEnd != 0) revert InvalidRound(); // last month is final from the 17th
        uint256 previous = MineCastCalendar.previousMonthId();
        // A distributor serves whole UTC months, so any moment of last month names its ledger.
        uint256 lastMonth = block.timestamp - date * 1 days;
        uint256 launch = token.launchTime();
        IMonthlyMiningV4 mining = IMonthlyMiningV4(token.distributorForDay(lastMonth < launch ? 0 : (lastMonth - launch) / 1 days));
        if (address(mining) == address(0)) revert InvalidRound();
        // No keeper needed: the opener closes last month's ledger (reverts until it is final) and settles last
        // month's round, whose vote and timelock ended long before the 17th, so its reservation is released.
        if (!mining.monthFinalized(previous)) mining.finalizeMonth(block.timestamp - block.timestamp % 1 days - (date - 1) * 1 days);
        if (rounds[previous].voteEnd != 0 && !rounds[previous].settled) _settle(rounds[previous], previous);
        r.mining = address(mining);
        r.miningMonth = previous;
        r.mined = mining.totalClaimedByMonth(previous);
        r.airdrop = number % 2 == 1;
        // A share of the free balance, so the treasury never empties in one round however many mine.
        r.budget = (token.balanceOf(address(this)) - reserved) * (r.airdrop ? AIRDROP_BPS : BURN_BPS) / 10_000;
        if (r.airdrop && r.budget > r.mined) r.budget = r.mined; // nobody receives more than they mined that month
        if (r.budget == 0) revert InvalidRound();
        r.remaining = r.budget;
        reserved += r.budget;
        r.snapshotTime = uint64(block.timestamp - 1);
        r.eligibleAt = uint64(block.timestamp - block.timestamp % 1 days - (date - 17) * 1 days - 1);
        r.voteEnd = uint64(block.timestamp + VOTE_PERIOD);
        emit Opened(month, previous, r.airdrop, r.budget, r.snapshotTime);
    }

    /// @notice One Yes/No vote weighted by mature stake at the immutable opening snapshot.
    function vote(uint256 month, bool yes) external {
        Round storage r = rounds[month];
        if (block.timestamp >= r.voteEnd || voted[month][msg.sender]) revert InvalidVote();
        uint256 weight = staking.votingPowerAt(msg.sender, r.snapshotTime); // timestamp clock
        if (weight == 0) revert InvalidVote();
        voted[month][msg.sender] = true;
        if (yes) r.yes += weight;
        else r.no += weight;
        emit VoteCast(month, msg.sender, yes, weight);
    }

    /// @notice Execute only the fixed action after voting and the successful-vote timelock.
    function settle(uint256 month) external nonReentrant {
        Round storage r = rounds[month];
        if (r.voteEnd == 0 || block.timestamp < r.voteEnd || r.settled) revert InvalidRound();
        if (r.yes > r.no && block.timestamp < r.voteEnd + TIMELOCK) revert InvalidRound();
        _settle(r, month);
    }

    function _settle(Round storage r, uint256 month) private {
        bool passed = r.yes > r.no;
        r.settled = true;
        if (passed && r.airdrop) {
            r.claimEnd = uint64(block.timestamp + AIRDROP_WINDOW);
        } else {
            reserved -= r.remaining;
            r.remaining = 0;
            if (passed) token.burn(r.budget);
        }
        emit Settled(month, passed);
    }

    /// @notice Prior-month claimed mining determines the caller's share; no backend approval.
    function claimAirdrop(uint256 month) external nonReentrant returns (uint256 amount) {
        Round storage r = rounds[month];
        // The first claimer settles a passed airdrop once its timelock is over.
        if (r.voteEnd != 0 && !r.settled && block.timestamp >= r.voteEnd + TIMELOCK) _settle(r, month);
        if (block.timestamp >= r.claimEnd || collected[month][msg.sender]) revert NothingToClaim();
        uint256 share = IMonthlyMiningV4(r.mining).claimedByMonth(r.miningMonth, msg.sender);
        amount = r.budget * share / r.mined;
        if (amount == 0) revert NothingToClaim();
        // Stake is read at a fixed calendar moment (end of the 16th), never at a moment someone picks.
        if (MineCastOpenStakingV4(address(staking)).stakeAtTime(msg.sender, r.eligibleAt) * 3 < share) revert NotEligible();
        collected[month][msg.sender] = true;
        r.remaining -= amount;
        reserved -= amount;
        IERC20(address(token)).safeTransfer(msg.sender, amount);
        emit AirdropClaimed(month, msg.sender, amount);
    }

    /// @notice Return expired airdrop reservations to the community treasury's available balance.
    function releaseExpiredAirdrop(uint256 month) external {
        Round storage r = rounds[month];
        if (r.claimEnd == 0 || block.timestamp < r.claimEnd || r.remaining == 0) revert InvalidRound();
        uint256 remainder = r.remaining;
        reserved -= remainder;
        r.remaining = 0;
        emit ReserveReleased(month, remainder);
    }
}
