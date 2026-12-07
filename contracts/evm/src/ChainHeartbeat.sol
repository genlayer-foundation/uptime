// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @title ChainHeartbeat
/// @notice The GenLayer Testnet Chain heartbeat's contract call (frontend/src/lib/chainbeat). Each run
/// writes its slot under the caller's own address, then reads it back. Ownerless and keyed by sender,
/// so nobody else can change what a given sender reads back. Holds no funds.
contract ChainHeartbeat {
    /// @notice The last slot each sender wrote.
    mapping(address => uint256) public lastSlot;
    /// @notice How many beats each sender has written.
    mapping(address => uint256) public beats;

    event Beat(address indexed sender, uint256 indexed slot, uint256 count);

    function beat(uint256 slot) external {
        uint256 n = ++beats[msg.sender];
        lastSlot[msg.sender] = slot;
        emit Beat(msg.sender, slot, n);
    }
}
