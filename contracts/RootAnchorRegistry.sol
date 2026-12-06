// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RootAnchorRegistry
/// @notice Minimal append-only EVM registry for Humanity Protocol 2080 root hashes.
/// @dev Owner-only writes; first write wins and never overwrites `anchoredAt`.
contract RootAnchorRegistry {
    address public immutable owner;
    mapping(bytes32 => uint256) public anchoredAt;

    event Anchored(bytes32 indexed rootHash, uint256 timestamp);

    error NotOwner();
    error ZeroHash();

    constructor() {
        owner = msg.sender;
    }

    /// @notice Anchors `rootHash` at `block.timestamp`.
    /// @dev Reverts if caller is not `owner` or if `rootHash` is zero.
    ///      If `rootHash` was already anchored, preserves the original timestamp without emitting a duplicate event.
    function anchor(bytes32 rootHash) external returns (uint256 timestamp) {
        if (msg.sender != owner) revert NotOwner();
        if (rootHash == bytes32(0)) revert ZeroHash();

        uint256 existing = anchoredAt[rootHash];
        if (existing != 0) {
            return existing;
        }

        timestamp = block.timestamp;
        anchoredAt[rootHash] = timestamp;
        emit Anchored(rootHash, timestamp);
    }
}
