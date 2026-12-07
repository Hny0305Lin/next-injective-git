// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {SuiteDirectory, RepositoryCore} from "../src/SuiteDirectory.sol";

contract SuiteDirectoryTest {
    SuiteDirectory private suite = new SuiteDirectory(address(this));
    RepositoryCore private core = suite.core();
    bytes32 private repo;

    function setUp() public {
        repo = core.createRepository("fictional-aurora-private", "main");
    }

    function testVersionAndModuleBinding() public view {
        require(suite.suiteVersion() == 5 && suite.state() == 1);
        require(suite.configuredChainId() == block.chainid);
        require(core.moduleId() == keccak256("igit.module.repository-core"));
        require(core.suiteDirectory() == address(suite));
        require(address(core).codehash == suite.coreCodeHash());
    }

    function testOwnerRevisionCASAndModeration() public {
        bytes32 first = sha256("encrypted manifest 1");
        bytes32 next = sha256("encrypted manifest 2");
        bytes20 commit = bytes20(uint160(123));
        core.updateRef(repo, "refs/heads/main", commit, first, 128, 0, bytes32(0));
        try core.updateRef(repo, "refs/heads/main", commit, next, 128, 0, bytes32(0)) {
            revert("stale write succeeded");
        } catch (bytes memory data) {
            require(bytes4(data) == RepositoryCore.StaleRef.selector);
        }
        core.setFrozen(repo, true);
        try core.updateRef(repo, "refs/heads/main", commit, next, 128, 1, first) {
            revert("frozen write succeeded");
        } catch (bytes memory data) {
            require(bytes4(data) == RepositoryCore.Unauthorized.selector);
        }
        core.setFrozen(repo, false);
        core.updateRef(repo, "refs/heads/main", commit, next, 128, 1, first);
        (,, uint64 size, uint64 revision) = core.refs(repo, keccak256("refs/heads/main"));
        require(size == 128 && revision == 2);
    }
}
