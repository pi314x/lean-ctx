// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";

/// @title Escrow for marketplace orders
/// @notice Holds a buyer's payment until delivery is confirmed or a dispute is resolved.
contract Escrow {
    enum State {
        None,
        Funded,
        Released,
        Refunded,
        Disputed
    }

    struct Deal {
        address buyer;
        address seller;
        uint256 amount;
        uint64 deadline;
        State state;
    }

    IERC20 public immutable token;
    address public arbiter;
    uint16 public feeBps;
    mapping(bytes32 => Deal) public deals;
    uint256 private locked = 1;

    event Funded(bytes32 indexed dealId, address indexed buyer, address indexed seller, uint256 amount);
    event Released(bytes32 indexed dealId, uint256 toSeller, uint256 fee);
    event Refunded(bytes32 indexed dealId, uint256 amount);
    event Disputed(bytes32 indexed dealId, address by);

    error NotParty();
    error WrongState(State expected, State actual);
    error DeadlineNotReached(uint64 deadline);
    error FeeTooHigh(uint16 feeBps);

    modifier nonReentrant() {
        require(locked == 1, "reentrant");
        locked = 2;
        _;
        locked = 1;
    }

    modifier onlyArbiter() {
        if (msg.sender != arbiter) revert NotParty();
        _;
    }

    constructor(IERC20 _token, address _arbiter, uint16 _feeBps) {
        if (_feeBps > 500) revert FeeTooHigh(_feeBps);
        token = _token;
        arbiter = _arbiter;
        feeBps = _feeBps;
    }

    /// @notice Buyer deposits the order amount; the deal can be refunded after `deadline` if not released.
    function fund(bytes32 dealId, address seller, uint256 amount, uint64 deadline) external nonReentrant {
        Deal storage deal = deals[dealId];
        if (deal.state != State.None) revert WrongState(State.None, deal.state);
        deals[dealId] = Deal({buyer: msg.sender, seller: seller, amount: amount, deadline: deadline, state: State.Funded});
        require(token.transferFrom(msg.sender, address(this), amount), "transfer failed");
        emit Funded(dealId, msg.sender, seller, amount);
    }

    /// @notice Buyer confirms delivery: the seller is paid minus the platform fee.
    function release(bytes32 dealId) external nonReentrant {
        Deal storage deal = deals[dealId];
        if (msg.sender != deal.buyer && msg.sender != arbiter) revert NotParty();
        if (deal.state != State.Funded && deal.state != State.Disputed) revert WrongState(State.Funded, deal.state);
        deal.state = State.Released;
        uint256 fee = (deal.amount * feeBps) / 10_000;
        require(token.transfer(deal.seller, deal.amount - fee), "payout failed");
        if (fee > 0) require(token.transfer(arbiter, fee), "fee transfer failed");
        emit Released(dealId, deal.amount - fee, fee);
    }

    /// @notice After the deadline, the buyer can take the money back if nothing was released.
    function refundAfterDeadline(bytes32 dealId) external nonReentrant {
        Deal storage deal = deals[dealId];
        if (msg.sender != deal.buyer) revert NotParty();
        if (deal.state != State.Funded) revert WrongState(State.Funded, deal.state);
        if (block.timestamp < deal.deadline) revert DeadlineNotReached(deal.deadline);
        deal.state = State.Refunded;
        require(token.transfer(deal.buyer, deal.amount), "refund failed");
        emit Refunded(dealId, deal.amount);
    }

    /// @notice Either party freezes the deal until the arbiter decides.
    function dispute(bytes32 dealId) external {
        Deal storage deal = deals[dealId];
        if (msg.sender != deal.buyer && msg.sender != deal.seller) revert NotParty();
        if (deal.state != State.Funded) revert WrongState(State.Funded, deal.state);
        deal.state = State.Disputed;
        emit Disputed(dealId, msg.sender);
    }

    /// @notice Arbiter splits a disputed deal; `toBuyerBps` of the amount goes back to the buyer.
    function resolveDispute(bytes32 dealId, uint16 toBuyerBps) external onlyArbiter nonReentrant {
        Deal storage deal = deals[dealId];
        if (deal.state != State.Disputed) revert WrongState(State.Disputed, deal.state);
        require(toBuyerBps <= 10_000, "bps");
        deal.state = State.Refunded;
        uint256 toBuyer = (deal.amount * toBuyerBps) / 10_000;
        if (toBuyer > 0) require(token.transfer(deal.buyer, toBuyer), "buyer transfer failed");
        if (deal.amount > toBuyer) require(token.transfer(deal.seller, deal.amount - toBuyer), "seller transfer failed");
        emit Refunded(dealId, toBuyer);
    }
}
