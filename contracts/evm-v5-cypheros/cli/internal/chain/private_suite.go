package chain

import (
	"context"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

//go:embed privateabi/*.json
var privateABIs embed.FS

const PrivateSuiteVersion = 5

type PrivateSuite struct {
	rpc     *EVMRPC
	block   string
	Core    common.Address
	coreABI abi.ABI
}

func loadPrivateABI(name string) (abi.ABI, error) {
	data, err := privateABIs.ReadFile("privateabi/" + name + ".json")
	if err != nil {
		return abi.ABI{}, err
	}
	return abi.JSON(strings.NewReader(string(data)))
}

// VerifyPrivateSuite pins discovery and all subsequent repository reads to one block.
func VerifyPrivateSuite(ctx context.Context, rpc *EVMRPC, directory string, expected uint64) (*PrivateSuite, error) {
	dir, err := normalizeEVMAddress(directory)
	if err != nil {
		return nil, err
	}
	id, err := rpc.ChainID(ctx)
	if err != nil {
		return nil, err
	}
	if expected == 0 || id != expected {
		return nil, errors.New("Suite v5 RPC chain ID mismatch")
	}
	height, err := rpc.BlockNumber(ctx)
	if err != nil {
		return nil, err
	}
	block := fmt.Sprintf("0x%x", height)
	code, err := rpc.CodeAt(ctx, dir, block)
	if err != nil || len(code) == 0 {
		return nil, errors.New("Suite v5 Directory code unavailable")
	}
	directoryABI, err := loadPrivateABI("SuiteDirectory")
	if err != nil {
		return nil, err
	}
	version, err := suiteUint64Call(ctx, rpc, dir, block, directoryABI, "suiteVersion")
	if err != nil || version != PrivateSuiteVersion {
		return nil, errors.New("Suite v5 Directory version mismatch")
	}
	active, err := suiteUint8Call(ctx, rpc, dir, block, directoryABI, "state")
	if err != nil || active != 1 {
		return nil, errors.New("Suite v5 Directory is inactive")
	}
	configured, err := suiteBigIntCall(ctx, rpc, dir, block, directoryABI, "configuredChainId")
	if err != nil || !configured.IsUint64() || configured.Uint64() != id {
		return nil, errors.New("Suite v5 Directory chain ID mismatch")
	}
	core, err := suiteAddressCall(ctx, rpc, dir, block, directoryABI, "core")
	if err != nil || core == (common.Address{}) {
		return nil, errors.New("Suite v5 RepositoryCore address invalid")
	}
	hash, err := suiteHashCall(ctx, rpc, dir, block, directoryABI, "coreCodeHash")
	if err != nil {
		return nil, err
	}
	code, err = rpc.CodeAt(ctx, core.Hex(), block)
	if err != nil || len(code) == 0 || crypto.Keccak256Hash(code) != hash {
		return nil, errors.New("Suite v5 RepositoryCore code hash mismatch")
	}
	coreABI, err := loadPrivateABI("RepositoryCore")
	if err != nil {
		return nil, err
	}
	moduleID, err := suiteHashCall(ctx, rpc, core.Hex(), block, coreABI, "moduleId")
	if err != nil || moduleID != crypto.Keccak256Hash([]byte("igit.module.repository-core")) {
		return nil, errors.New("Suite v5 RepositoryCore ID mismatch")
	}
	binding, err := suiteAddressCall(ctx, rpc, core.Hex(), block, coreABI, "suiteDirectory")
	if err != nil || binding != common.HexToAddress(dir) {
		return nil, errors.New("Suite v5 RepositoryCore Directory binding mismatch")
	}
	return &PrivateSuite{rpc: rpc, block: block, Core: core, coreABI: coreABI}, nil
}

type PrivateRepository struct {
	Owner         common.Address
	Name          string
	DefaultBranch string
	Frozen        bool
}
type PrivateRef struct {
	Commit   string
	Digest   string
	Size     int64
	Revision uint64
}

func (s *PrivateSuite) Repository(ctx context.Context, id common.Hash) (PrivateRepository, error) {
	out, err := suiteCall(ctx, s.rpc, s.Core.Hex(), s.block, s.coreABI, "repositories", id)
	if err != nil {
		return PrivateRepository{}, err
	}
	owner := out[0].(common.Address)
	if owner == (common.Address{}) {
		return PrivateRepository{}, errors.New("Suite v5 repository does not exist in this Directory")
	}
	return PrivateRepository{owner, out[1].(string), out[2].(string), out[3].(bool)}, nil
}

func (s *PrivateSuite) Ref(ctx context.Context, id common.Hash, ref string) (PrivateRef, error) {
	out, err := suiteCall(ctx, s.rpc, s.Core.Hex(), s.block, s.coreABI, "refs", id, crypto.Keccak256Hash([]byte(ref)))
	if err != nil {
		return PrivateRef{}, err
	}
	commit, digest := out[0].([20]byte), out[1].([32]byte)
	size := out[2].(uint64)
	if size > 32<<20 {
		return PrivateRef{}, errors.New("Suite v5 manifest exceeds size limit")
	}
	return PrivateRef{hex.EncodeToString(commit[:]), hex.EncodeToString(digest[:]), int64(size), out[3].(uint64)}, nil
}

func (s *PrivateSuite) Encode(method string, args ...any) ([]byte, error) {
	return s.coreABI.Pack(method, args...)
}

func PrivateRepositoryID(owner common.Address, name string) common.Hash {
	values := abi.Arguments{{Type: abi.Type{T: abi.AddressTy, Size: 20}}, {Type: abi.Type{T: abi.StringTy}}}
	encoded, _ := values.Pack(owner, name)
	return crypto.Keccak256Hash(encoded)
}
