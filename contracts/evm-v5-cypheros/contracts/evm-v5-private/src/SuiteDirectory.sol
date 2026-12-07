// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice Public mode-1 control plane. Modes 2 and 3 never call this module.
contract RepositoryCore {
    bytes32 public constant moduleId = keccak256("igit.module.repository-core");
    address public immutable suiteDirectory;
    address public immutable moderator;

    struct Repository {
        address owner;
        string name;
        string defaultBranch;
        bool frozen;
    }

    struct Ref {
        bytes20 commit;
        bytes32 manifestDigest;
        uint64 manifestSize;
        uint64 revision;
    }

    mapping(bytes32 => Repository) public repositories;
    mapping(bytes32 => mapping(bytes32 => Ref)) public refs;

    error InvalidRepository();
    error InvalidRef();
    error Unauthorized();
    error StaleRef();

    event RepositoryCreated(bytes32 indexed repository, address indexed owner, string name, string defaultBranch);
    event RefUpdated(bytes32 indexed repository, string refName, Ref refState, address indexed updater);
    event RepositoryFrozen(bytes32 indexed repository, bool frozen);

    constructor(address directory, address moderator_) {
        suiteDirectory = directory;
        moderator = moderator_;
    }

    function createRepository(string calldata name, string calldata defaultBranch) external returns (bytes32 id) {
        if (bytes(name).length == 0 || bytes(name).length > 100 || bytes(defaultBranch).length == 0
            || bytes(defaultBranch).length > 200) revert InvalidRepository();
        id = keccak256(abi.encode(msg.sender, name));
        if (repositories[id].owner != address(0)) revert InvalidRepository();
        repositories[id] = Repository(msg.sender, name, defaultBranch, false);
        emit RepositoryCreated(id, msg.sender, name, defaultBranch);
    }

    function setFrozen(bytes32 id, bool frozen) external {
        if (msg.sender != moderator) revert Unauthorized();
        if (repositories[id].owner == address(0)) revert InvalidRepository();
        repositories[id].frozen = frozen;
        emit RepositoryFrozen(id, frozen);
    }

    function updateRef(
        bytes32 id,
        string calldata refName,
        bytes20 commit,
        bytes32 manifestDigest,
        uint64 manifestSize,
        uint64 expectedRevision,
        bytes32 expectedDigest
    ) external {
        Repository storage repository = repositories[id];
        if (repository.owner != msg.sender || repository.frozen) revert Unauthorized();
        if (bytes(refName).length == 0 || bytes(refName).length > 200 || commit == bytes20(0)
            || manifestDigest == bytes32(0) || manifestSize < 29 || manifestSize > 32 * 1024 * 1024) revert InvalidRef();
        bytes32 refID = keccak256(bytes(refName));
        Ref storage previous = refs[id][refID];
        if (previous.revision != expectedRevision || previous.manifestDigest != expectedDigest) revert StaleRef();
        Ref memory updated = Ref(commit, manifestDigest, manifestSize, previous.revision + 1);
        refs[id][refID] = updated;
        emit RefUpdated(id, refName, updated, msg.sender);
    }
}

/// @notice Immutable Directory for the local public mode-1 contract experiment.
contract SuiteDirectory {
    uint64 public constant suiteVersion = 5;
    uint8 public constant state = 1;
    uint256 public immutable configuredChainId;
    RepositoryCore public immutable core;
    bytes32 public immutable coreCodeHash;

    constructor(address moderator) {
        require(moderator != address(0));
        configuredChainId = block.chainid;
        RepositoryCore repository = new RepositoryCore(address(this), moderator);
        core = repository;
        coreCodeHash = address(repository).codehash;
    }
}
