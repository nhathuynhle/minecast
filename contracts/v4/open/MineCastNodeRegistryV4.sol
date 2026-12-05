// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TokenCastOpenV4} from "./TokenCastOpenV4.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Permissionless validator escrow. Its operator may rotate the signing key and add to a running
///         position; an addition waits JOIN_DELAY like a new registration.
/// @dev An operator may create several positions, but splitting never increases voting weight.
contract MineCastNodeRegistryV4 is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Checkpoints for Checkpoints.Trace208;
    uint256 public constant MIN_NODE_BOND = 1_000_000 ether;
    uint256 public constant MIN_TOTAL_BOND = 1_000_000 ether;
    uint256 public constant JOIN_DELAY = 3 days;
    uint256 public constant EXIT_DELAY = 30 days;
    /// @notice Report days a key may miss before anyone can remove it from future quorums.
    uint256 public constant INACTIVITY_DAYS = 14;
    /// @notice Certified days a key may miss (while others keep certifying) before anyone can remove it.
    uint256 public constant MISSED_CERTIFIED_DAYS = 14;
    uint256 public constant STALLED_DAYS = 3;
    uint64 private constant NEVER = type(uint64).max;

    struct Node {
        address operator;
        uint64 readyAt;
        uint64 startDay;
        uint64 endDay;
        uint208 weight;
        bool activated;
        bool slashed;
        bool withdrawn;
    }
    TokenCastOpenV4 public immutable token;
    mapping(address signingKey => Node) public nodes;
    mapping(address signingKey => uint256) public lastSignedDay;
    mapping(address operator => address[]) private _keysOf;
    Checkpoints.Trace208 private _totalWeight;
    uint256 public totalEscrowed;
    /// @notice Number of days whose report reached the >2/3 quorum so far.
    uint64 public certifiedDays;
    /// @notice certifiedDays when the key last co-signed a certified report, or when it was activated.
    mapping(address signingKey => uint64) public certifiedMark;
    mapping(uint256 day => mapping(address signingKey => bool)) public certifiedSigner;
    /// @notice The key that took over a rotated key's escrow (and its liabilities).
    mapping(address signingKey => address) public successorOf;
    /// @notice Stalled days in a row on which a key stayed off the majority report; `behindUntil` is the last
    ///         such day + 1, so only the following day extends the run.
    mapping(address signingKey => uint256) public behindRun;
    mapping(address signingKey => uint256) public behindUntil;
    /// @notice CAST added to a running key that does not count yet, and when it may.
    mapping(address signingKey => uint256) public pendingBond;
    mapping(address signingKey => uint64) public pendingBondReadyAt;
    /// @dev Signing weight by day, so an addition never changes a past day's weight.
    mapping(address signingKey => Checkpoints.Trace208) private _weightOf;
    /// @dev Every signing key ever registered or rotated in, so apps can list the network without scanning logs.
    address[] private _allKeys;

    error InvalidNode();
    error InvalidPhase();
    error Unauthorized();
    event Registered(address indexed signingKey, address indexed operator, uint256 amount, uint256 readyAt);
    event Activated(address indexed signingKey, uint256 indexed startDay, uint256 weight);
    event ExitRequested(address indexed signingKey, uint256 indexed endDay, uint256 withdrawAt);
    event Withdrawn(address indexed signingKey, address indexed operator, uint256 amount);
    event Slashed(address indexed signingKey, uint256 indexed offenseDay, uint256 amount);
    event Ejected(address indexed signingKey, uint256 indexed endDay, uint256 lastActiveDay);
    event EjectedByGovernance(address indexed signingKey, uint256 indexed endDay);
    event KeyRotated(address indexed oldKey, address indexed newKey, uint256 indexed day);
    event BondAdded(address indexed signingKey, uint256 amount, uint256 readyAt);
    event BondActivated(address indexed signingKey, uint256 indexed day, uint256 weight);

    constructor(TokenCastOpenV4 token_) {
        if (address(token_).code.length == 0) revert InvalidNode();
        token = token_;
    }

    /// @notice Deposit actual CAST. A retired signing key can never be reused.
    function registerNode(address signingKey, uint256 amount) external nonReentrant {
        if (signingKey == address(0) || signingKey.code.length != 0 || nodes[signingKey].operator != address(0)
            || amount < MIN_NODE_BOND || amount > type(uint208).max) revert InvalidNode();
        IERC20(address(token)).safeTransferFrom(msg.sender, address(this), amount);
        nodes[signingKey] = Node(msg.sender, uint64(block.timestamp + JOIN_DELAY), NEVER, NEVER,
            uint208(amount), false, false, false);
        _keysOf[msg.sender].push(signingKey);
        _allKeys.push(signingKey);
        totalEscrowed += amount;
        emit Registered(signingKey, msg.sender, amount, block.timestamp + JOIN_DELAY);
    }

    /// @notice Anyone can activate a matured registration; it affects only the next daily boundary.
    function activateNode(address signingKey) external {
        Node storage n = nodes[signingKey];
        if (n.operator == address(0) || n.activated || n.withdrawn || n.endDay != NEVER || block.timestamp < n.readyAt) revert InvalidPhase();
        uint48 day = _nextDay();
        n.activated = true;
        n.startDay = day;
        _weightOf[signingKey].push(day, n.weight);
        certifiedMark[signingKey] = certifiedDays;
        _totalWeight.push(day, _totalWeight.latest() + n.weight);
        emit Activated(signingKey, day, n.weight);
    }

    /// @notice Add CAST to a running key, so one node can grow instead of starting another. Like a new
    ///         registration, the addition waits JOIN_DELAY (each addition restarts it), then counts from the
    ///         next daily boundary once activated.
    function addBond(address signingKey, uint256 amount) external nonReentrant {
        Node storage n = nodes[signingKey];
        if (msg.sender != n.operator) revert Unauthorized();
        if (!n.activated || n.endDay != NEVER || n.slashed || amount == 0
            || uint256(n.weight) + pendingBond[signingKey] + amount > type(uint208).max) revert InvalidPhase();
        IERC20(address(token)).safeTransferFrom(msg.sender, address(this), amount);
        pendingBond[signingKey] += amount;
        pendingBondReadyAt[signingKey] = uint64(block.timestamp + JOIN_DELAY);
        totalEscrowed += amount;
        emit BondAdded(signingKey, amount, block.timestamp + JOIN_DELAY);
    }

    /// @notice Anyone can count a matured addition; like activateNode it affects only the next daily boundary.
    function activateBond(address signingKey) external {
        Node storage n = nodes[signingKey];
        uint256 amount = pendingBond[signingKey];
        if (amount == 0 || n.endDay != NEVER || n.slashed || block.timestamp < pendingBondReadyAt[signingKey]) revert InvalidPhase();
        uint48 day = _nextDay();
        pendingBond[signingKey] = 0;
        n.weight += uint208(amount);
        _weightOf[signingKey].push(day, n.weight);
        _totalWeight.push(day, _totalWeight.latest() + uint208(amount));
        emit BondActivated(signingKey, day, n.weight);
    }

    /// @notice Leave future snapshots. All past-day liabilities remain locked for 30 days.
    function requestExit(address signingKey) external {
        Node storage n = nodes[signingKey];
        if (msg.sender != n.operator) revert Unauthorized();
        if (n.endDay != NEVER || n.withdrawn || n.slashed) revert InvalidPhase();
        _exit(signingKey, n);
    }

    /// @notice Replace a lost or retired signing key without the join delay. From the next day the new key
    ///         carries this escrow; an equivocation later proven against the old key still burns it.
    function rotateKey(address oldKey, address newKey) external {
        Node storage o = nodes[oldKey];
        if (msg.sender != o.operator) revert Unauthorized();
        if (!o.activated || o.endDay != NEVER || o.slashed) revert InvalidPhase();
        if (newKey == address(0) || newKey.code.length != 0 || nodes[newKey].operator != address(0)) revert InvalidNode();
        uint48 day = _nextDay();
        o.endDay = day;
        o.withdrawn = true; // the escrow moved; total weight is unchanged across the switch
        nodes[newKey] = Node(msg.sender, uint64(block.timestamp), day, NEVER, o.weight, true, false, false);
        _weightOf[newKey].push(day, o.weight);
        (pendingBond[newKey], pendingBondReadyAt[newKey], pendingBond[oldKey]) = (pendingBond[oldKey], pendingBondReadyAt[oldKey], 0);
        _keysOf[msg.sender].push(newKey);
        _allKeys.push(newKey);
        successorOf[oldKey] = newKey;
        certifiedMark[newKey] = certifiedDays;
        emit KeyRotated(oldKey, newKey, day);
        emit Activated(newKey, day, o.weight);
    }

    /// @notice The day's distributor records that this key signed some report for `day`.
    function recordSignature(address signingKey, uint256 day) external {
        if (msg.sender != token.distributorForDay(day) || msg.sender == address(0)) revert Unauthorized();
        if (day > lastSignedDay[signingKey]) lastSignedDay[signingKey] = day;
    }

    /// @notice Anyone may remove a key that signed nothing for INACTIVITY_DAYS report days, or that kept
    ///         signing but joined none of the last MISSED_CERTIFIED_DAYS reports the quorum certified, so an
    ///         abandoned or dissenting bond cannot erode the >2/3 margin forever. Escrow returns normally.
    /// @dev Day d is signable from dayEnd(d)+30m, i.e. early in day d+1; two extra days are grace.
    function ejectInactive(address signingKey) external {
        Node storage n = nodes[signingKey];
        uint256 last = lastSignedDay[signingKey] > n.startDay ? lastSignedDay[signingKey] : n.startDay;
        bool silent = token.currentDay() >= last + INACTIVITY_DAYS + 3;
        bool outvoted = certifiedDays >= certifiedMark[signingKey] + MISSED_CERTIFIED_DAYS;
        if (!n.activated || n.endDay != NEVER || n.slashed || !(silent || outvoted)) revert InvalidPhase();
        _exit(signingKey, n);
        emit Ejected(signingKey, n.endDay, last);
    }

    /// @notice The day's distributor reports that `signingKey` stayed off a stalled day's majority report.
    ///         STALLED_DAYS such days in a row eject it (escrow returns normally): a bond can stall the network
    ///         only while it is larger than the side it blocks.
    function recordBehind(address signingKey, uint256 day) external {
        if (msg.sender != token.distributorForDay(day) || msg.sender == address(0)) revert Unauthorized();
        Node storage n = nodes[signingKey];
        uint256 last = behindUntil[signingKey];
        if (!n.activated || n.endDay != NEVER || n.slashed || day < last) revert InvalidPhase();
        behindRun[signingKey] = day == last ? behindRun[signingKey] + 1 : 1;
        behindUntil[signingKey] = day + 1;
        if (behindRun[signingKey] < STALLED_DAYS) return;
        _exit(signingKey, n);
        emit Ejected(signingKey, n.endDay, day);
    }

    /// @notice Stake governance (the token's timelock) may remove a key it judges to be stalling the quorum,
    ///         e.g. more than a third of stake signing reports that never certify. Escrow returns normally.
    function ejectByGovernance(address signingKey) external {
        if (msg.sender != token.governance() || msg.sender == address(0)) revert Unauthorized();
        Node storage n = nodes[signingKey];
        if (n.operator == address(0) || n.endDay != NEVER || n.withdrawn) revert InvalidPhase();
        _exit(signingKey, n);
        emit EjectedByGovernance(signingKey, n.endDay);
    }

    /// @notice The day's distributor reports that `day` reached the quorum for the first time.
    function noteCertifiedDay(uint256 day) external {
        if (msg.sender != token.distributorForDay(day) || msg.sender == address(0)) revert Unauthorized();
        ++certifiedDays;
    }

    /// @notice The day's distributor credits a key whose signature is on that day's certified report.
    function recordCertifiedSignature(address signingKey, uint256 day) external {
        if (msg.sender != token.distributorForDay(day) || msg.sender == address(0)) revert Unauthorized();
        if (certifiedSigner[day][signingKey]) return;
        certifiedSigner[day][signingKey] = true;
        certifiedMark[signingKey] = certifiedDays;
    }

    /// @notice Every signing key ever registered by `operator`, including exited ones.
    function keysOf(address operator) external view returns (address[] memory) { return _keysOf[operator]; }
    /// @notice Every signing key in registration order (rotated-in keys included); read a key's state with `nodes`.
    function keyCount() external view returns (uint256) { return _allKeys.length; }
    function keyAt(uint256 index) external view returns (address) { return _allKeys[index]; }

    function _exit(address signingKey, Node storage n) private {
        uint48 day = _nextDay();
        n.endDay = day;
        if (n.activated) _totalWeight.push(day, _totalWeight.latest() - n.weight);
        emit ExitRequested(signingKey, day, _withdrawAt(n));
    }

    /// @notice Return only the caller's remaining escrow after every possible offense window.
    function withdrawNode(address signingKey) external nonReentrant {
        Node storage n = nodes[signingKey];
        if (msg.sender != n.operator) revert Unauthorized();
        if (n.endDay == NEVER || n.withdrawn || n.slashed || block.timestamp < _withdrawAt(n)) revert InvalidPhase();
        n.withdrawn = true;
        uint256 amount = n.weight + pendingBond[signingKey]; // an addition that never counted returns too
        pendingBond[signingKey] = 0;
        totalEscrowed -= amount;
        IERC20(address(token)).safeTransfer(n.operator, amount);
        emit Withdrawn(signingKey, n.operator, amount);
    }

    /// @notice Burn escrow only after the fixed distributor proves two conflicting signatures.
    /// @dev Slashing never rewrites a historical snapshot or creates a reporter mint reward.
    function slashEquivocation(address signingKey, uint256 offenseDay) external nonReentrant {
        if (msg.sender != token.distributorForDay(offenseDay) || msg.sender == address(0)) revert Unauthorized();
        if (nodes[signingKey].slashed || weightAt(signingKey, offenseDay) == 0
            || block.timestamp >= uint256(token.launchTime()) + (offenseDay + 1) * 1 days + EXIT_DELAY) revert InvalidPhase();
        address holder = signingKey; // a rotated key's escrow sits with its latest successor
        while (successorOf[holder] != address(0)) holder = successorOf[holder];
        Node storage n = nodes[holder];
        if (n.withdrawn) revert InvalidPhase();
        bool burned = n.slashed; // the escrow this key shares with its successor may have burned already
        nodes[signingKey].slashed = true;
        if (burned) return;
        n.slashed = true;
        uint48 day = _nextDay();
        if (n.endDay > day) {
            n.endDay = day;
            _totalWeight.push(day, _totalWeight.latest() - n.weight);
        }
        uint256 amount = n.weight + pendingBond[holder]; // the whole escrow burns, pending additions included
        pendingBond[holder] = 0;
        totalEscrowed -= amount;
        token.burn(amount);
        emit Slashed(signingKey, offenseDay, amount);
    }

    /// @notice Fixed signing weight at the start of a day; excludes later deposits and exits.
    function weightAt(address signingKey, uint256 day) public view returns (uint256) {
        Node storage n = nodes[signingKey];
        return n.activated && day >= n.startDay && day < n.endDay && day <= type(uint48).max
            ? _weightOf[signingKey].upperLookup(uint48(day)) : 0;
    }

    /// @notice Snapshot denominator includes offline validators. Slashing only affects future days.
    function totalWeightAt(uint256 day) external view returns (uint256) {
        if (day > type(uint48).max) revert InvalidPhase();
        return _totalWeight.upperLookup(uint48(day));
    }

    /// @notice A slashed key cannot add new support to an uncertified report.
    function isSlashed(address signingKey) external view returns (bool) { return nodes[signingKey].slashed; }

    /// @notice Earliest escrow withdrawal time, or zero if no exit was requested.
    function withdrawAt(address signingKey) external view returns (uint256) {
        Node storage n = nodes[signingKey];
        return n.endDay == NEVER ? 0 : _withdrawAt(n);
    }

    function _nextDay() private view returns (uint48) {
        if (block.timestamp < token.launchTime()) return 0;
        uint256 day = (block.timestamp - token.launchTime()) / 1 days + 1;
        if (day > type(uint48).max) revert InvalidPhase();
        return uint48(day);
    }

    function _withdrawAt(Node storage n) private view returns (uint256) {
        return uint256(token.launchTime()) + uint256(n.endDay) * 1 days + EXIT_DELAY;
    }
}
