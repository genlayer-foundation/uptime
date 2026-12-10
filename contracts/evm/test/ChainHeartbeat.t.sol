// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import { Test } from "forge-std/Test.sol";
import { ChainHeartbeat } from "../src/ChainHeartbeat.sol";

contract ChainHeartbeatTest is Test {
    ChainHeartbeat hb;
    address a = address(0xA11CE);
    address b = address(0xB0B);

    event Beat(address indexed sender, string jobId, uint256 indexed slot, uint256 count);

    function setUp() public {
        hb = new ChainHeartbeat();
    }

    function test_beatIsReadBackForItsSenderJobAndSlot() public {
        vm.expectEmit(true, true, false, true, address(hb));
        emit Beat(a, "job1", 7, 1);
        vm.prank(a);
        hb.beat("job1", 7);
        assertTrue(hb.beaten(a, "job1", 7));
        assertFalse(hb.beaten(a, "job1", 8));
        assertEq(hb.beats(a, "job1"), 1);
    }

    function test_jobsAndSendersAreSeparate() public {
        vm.prank(a);
        hb.beat("job1", 7);
        assertFalse(hb.beaten(a, "job2", 7), "another job of the same sender");
        assertFalse(hb.beaten(b, "job1", 7), "the same job id from another sender");
        vm.prank(b);
        hb.beat("job1", 9);
        assertEq(hb.beats(a, "job1"), 1);
        assertEq(hb.beats(b, "job1"), 1);
    }

    function test_holdsNoFunds() public {
        vm.deal(a, 1 ether);
        vm.prank(a);
        (bool ok,) = address(hb).call{ value: 1 }("");
        assertFalse(ok);
    }
}
