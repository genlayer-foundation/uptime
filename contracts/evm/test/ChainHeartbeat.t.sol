// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import { Test } from "forge-std/Test.sol";
import { ChainHeartbeat } from "../src/ChainHeartbeat.sol";

contract ChainHeartbeatTest is Test {
    ChainHeartbeat hb;
    address a = address(0xA11CE);
    address b = address(0xB0B);

    event Beat(address indexed sender, uint256 indexed slot, uint256 count);

    function setUp() public {
        hb = new ChainHeartbeat();
    }

    function test_beatRecordsSlotAndCountPerSender() public {
        vm.expectEmit(true, true, false, true, address(hb));
        emit Beat(a, 7, 1);
        vm.prank(a);
        hb.beat(7);
        vm.prank(a);
        hb.beat(9);
        assertEq(hb.lastSlot(a), 9);
        assertEq(hb.beats(a), 2);
    }

    function test_otherSendersCannotTouchMySlot() public {
        vm.prank(a);
        hb.beat(5);
        vm.prank(b);
        hb.beat(123);
        assertEq(hb.lastSlot(a), 5);
        assertEq(hb.beats(a), 1);
        assertEq(hb.lastSlot(b), 123);
    }

    function testFuzz_beat(uint256 slot) public {
        vm.prank(a);
        hb.beat(slot);
        assertEq(hb.lastSlot(a), slot);
    }
}
