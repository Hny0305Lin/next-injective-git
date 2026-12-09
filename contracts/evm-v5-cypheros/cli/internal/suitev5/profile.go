// Package suitev5 contains the isolated mode-1 private Git experiment.
package suitev5

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/chain"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/config"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore/s3store"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/storageconfig"

	"github.com/ethereum/go-ethereum/common"
)

var (
	addressPattern  = regexp.MustCompile("^0x[0-9a-f]{40}$")
	repoPattern     = regexp.MustCompile("^0x[0-9a-f]{64}$")
	resourcePattern = regexp.MustCompile("^[a-f0-9]{32}$")
	branchPattern   = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,198}$")
)

type Profile struct {
	Version      int    `json:"version"`
	ChainID      uint64 `json:"chainId"`
	Directory    string `json:"directory"`
	RPC          string `json:"rpc"`
	Origin       string `json:"origin"`
	WebOrigin    string `json:"webOrigin,omitempty"`
	ObjectOrigin string `json:"objectOrigin,omitempty"`
}

type Settings struct {
	Profile
	KeyName   string                 `json:"keyName,omitempty"`
	ObjectDir string                 `json:"objectDir,omitempty"`
	Storage   *storageconfig.Profile `json:"storage,omitempty"`
	Listen    string                 `json:"listen,omitempty"`
	home      string
}

func loopback(value string) bool {
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.User != nil || u.Path != "" ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0 && value == "http://"+u.Host
}

func (p Profile) validate() error {
	if p.Version != chain.PrivateSuiteVersion || p.ChainID == 0 || p.ChainID > 1<<53-1 ||
		!addressPattern.MatchString(p.Directory) {
		return errors.New("invalid isolated Suite v5 profile / Suite v5 隔离配置无效")
	}
	if p.WebOrigin == "" {
		if !loopback(p.Origin) || (!loopback(p.RPC) && !p.loopbackTestnet()) {
			return errors.New("local Suite v5 requires loopback origins or a private testnet author profile / 本地 Suite v5 需要回环来源或私有测试网作者配置")
		}
	} else if p.ChainID != 1439 || !httpsOrigin(p.Origin) || !httpsOrigin(p.WebOrigin) ||
		p.Origin == p.WebOrigin || !httpsOrigin(p.RPC) || p.ObjectOrigin == "" {
		return errors.New("invalid public Suite v5 testnet profile / Suite v5 公共测试网配置无效")
	}
	if p.ObjectOrigin != "" && !httpsOrigin(p.ObjectOrigin) {
		return errors.New("invalid Suite v5 object origin / Suite v5 对象来源无效")
	}
	return nil
}

func httpsOrigin(value string) bool {
	u, err := url.Parse(value)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" &&
		u.User == nil && value == "https://"+u.Host
}

func (p Profile) testnetWritesAllowed() bool {
	return (p.WebOrigin == "" && p.ChainID == 31337) ||
		(p.ChainID == 1439 && (p.WebOrigin != "" || p.loopbackTestnet()))
}

func (p Profile) loopbackTestnet() bool {
	return p.ChainID == 1439 && p.WebOrigin == "" && loopback(p.Origin) && httpsOrigin(p.RPC) && httpsOrigin(p.ObjectOrigin)
}

func Load(directory string) (Settings, error) {
	var s Settings
	if os.Getenv("IGIT_HOME") == "" {
		return s, errors.New("Suite v5 requires an isolated IGIT_HOME / Suite v5 需要独立的 IGIT_HOME")
	}
	home, err := config.Dir()
	if err != nil {
		return s, err
	}
	home, err = filepath.Abs(home)
	if err != nil {
		return s, err
	}
	file, err := os.Open(filepath.Join(home, "suite-v5.json"))
	if err != nil {
		return s, err
	}
	defer file.Close()
	if err = decodeJSON(file, 64<<10, &s); err != nil {
		return s, err
	}
	s.home = home
	if err = s.Profile.validate(); err != nil {
		return s, err
	}
	if s.Profile.loopbackTestnet() && s.Storage == nil {
		return s, errors.New("Suite v5 testnet author requires private cloud storage / Suite v5 测试网作者需要私有云存储")
	}
	if directory != "" && s.Directory != directory {
		return s, errors.New("remote Directory differs from Suite v5 profile / 远程 Directory 与 Suite v5 配置不符")
	}
	if s.Storage != nil {
		if err = s3store.ValidatePrivateProfile(*s.Storage); err != nil {
			return s, err
		}
		endpoint, err := s.Storage.Endpoint()
		if err != nil || endpoint != s.ObjectOrigin || s.ObjectDir != "" {
			return s, errors.New("Suite v5 storage origin mismatch / Suite v5 存储来源不符")
		}
	}
	if s.ObjectDir != "" && (!filepath.IsAbs(s.ObjectDir) || s.ObjectOrigin != "") {
		return s, errors.New("local storage requires an absolute path / 本地存储需要绝对路径")
	}
	return s, nil
}

var httpClient = &http.Client{
	Timeout:       45 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (p Profile) rpc() *chain.EVMRPC { return chain.NewEVMRPCWithClient(p.RPC, httpClient) }

func parseRepoID(id string) (common.Hash, error) {
	if !repoPattern.MatchString(id) {
		return common.Hash{}, errors.New("invalid Suite v5 repository ID / Suite v5 仓库 ID 无效")
	}
	return common.HexToHash(id), nil
}

func branchRef(branch string) (string, error) {
	if !branchPattern.MatchString(branch) || strings.HasSuffix(branch, "/") || strings.Contains(branch, "//") {
		return "", errors.New("invalid Suite v5 branch / Suite v5 分支无效")
	}
	return "refs/heads/" + branch, nil
}

type snapshot struct {
	chain.PrivateRepository
	chain.PrivateRef
	Ref   string
	suite *chain.PrivateSuite
}

func (p Profile) repository(ctx context.Context, id string) (snapshot, error) {
	repoID, err := parseRepoID(id)
	if err != nil {
		return snapshot{}, err
	}
	suite, err := chain.VerifyPrivateSuite(ctx, p.rpc(), p.Directory, p.ChainID)
	if err != nil {
		return snapshot{}, err
	}
	repo, err := suite.Repository(ctx, repoID)
	if err != nil {
		return snapshot{}, err
	}
	ref, err := branchRef(repo.DefaultBranch)
	if err != nil {
		return snapshot{}, fmt.Errorf("Directory %s: %w", p.Directory, err)
	}
	version, err := suite.Ref(ctx, repoID, ref)
	return snapshot{repo, version, ref, suite}, err
}
