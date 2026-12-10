// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @title ChainHeartbeat
/// @notice The contract behind Uptime's "Testnet Chain Heartbeat" preset (frontend/src/lib/jobs/presets.ts):
/// a job writes its run's slot with `beat`, then reads it back with `beaten`. Every Uptime job is signed by
/// the same Uptime wallet, so beats are filed under (sender, jobId): a job can only ever touch its own
/// record (lib/jobs/targets.ts makes the first argument this job's id). Ownerless; holds no funds.
contract ChainHeartbeat {
    mapping(bytes32 => bool) private _beaten;
    /// @notice How many beats each (sender, jobId) has written.
    mapping(address => mapping(string => uint256)) public beats;

    event Beat(address indexed sender, string jobId, uint256 indexed slot, uint256 count);

    function beat(string calldata jobId, uint256 slot) external {
        _beaten[_key(msg.sender, jobId, slot)] = true;
        uint256 n = ++beats[msg.sender][jobId];
        emit Beat(msg.sender, jobId, slot, n);
    }

    /// @notice Whether `sender` wrote `slot` for `jobId`.
    function beaten(address sender, string calldata jobId, uint256 slot) external view returns (bool) {
        return _beaten[_key(sender, jobId, slot)];
    }

    function _key(address sender, string calldata jobId, uint256 slot) private pure returns (bytes32) {
        return keccak256(abi.encode(sender, jobId, slot));
    }
}
