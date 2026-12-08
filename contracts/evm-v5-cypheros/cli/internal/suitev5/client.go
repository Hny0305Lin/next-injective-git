package suitev5

import (
	"context"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/chain"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/config"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/fileprotection"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/gitio"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore/s3store"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/strictjson"
	"github.com/ethereum/go-ethereum/common"
)

func (p Profile) repositoryChain(ctx context.Context) (*chain.PrivateSuite, error) {
	return chain.VerifyPrivateSuite(ctx, p.rpc(), p.Directory, p.ChainID)
}

func (s Settings) transact(ctx context.Context, suite *chain.PrivateSuite, method string, args ...any) error {
	if !s.testnetWritesAllowed() {
		return errors.New("Suite v5 writes require local chain 31337 or the public 1439 testnet profile / Suite v5 写入需要本地 31337 或公共 1439 测试网配置")
	}
	data, err := suite.Encode(method, args...)
	if err != nil {
		return err
	}
	_, err = chain.NewEVMTransactor(config.Config{EVMChainID: s.ChainID}, s.rpc(), s.signer()).Send(ctx, suite.Core.Hex(), data, "")
	return err
}

func (s Settings) create(ctx context.Context, name, branch string) (string, error) {
	if _, err := branchRef(branch); err != nil {
		return "", err
	}
	if name == "" || len(name) > 100 {
		return "", errors.New("invalid Suite v5 repository name")
	}
	suite, err := s.repositoryChain(ctx)
	if err != nil {
		return "", err
	}
	owner, err := s.signer().EVMAddress()
	if err != nil {
		return "", err
	}
	id := strings.ToLower(chain.PrivateRepositoryID(owner, name).Hex())
	if err = s.transact(ctx, suite, "createRepository", name, branch); err != nil {
		return "", err
	}
	return id, nil
}

func (s Settings) register(ctx context.Context) error {
	if _, err := s.repositoryChain(ctx); err != nil {
		return err
	}
	id, err := s.identity()
	if err != nil {
		return err
	}
	return id.manage(ctx, s.Profile, strings.Repeat("0", 32), management{Operation: "register"}, &struct{}{})
}

func (s Settings) setMember(ctx context.Context, repoID, wallet string, grant bool) error {
	current, err := s.repository(ctx, repoID)
	if err != nil {
		return err
	}
	id, err := s.identity()
	if err != nil {
		return err
	}
	if current.Owner != common.HexToAddress(id.wallet) || current.Frozen || !addressPattern.MatchString(wallet) || wallet == id.wallet {
		return errDenied
	}
	request := management{Operation: "revoke", Target: wallet}
	if grant {
		var keys audience
		if err := id.manage(ctx, s.Profile, repoID, management{Operation: "audience", Target: wallet}, &keys); err != nil {
			return err
		}
		if keys.Publications[current.Digest].Envelope == "" || keys.TargetKey == "" {
			return errors.New("publish the repository and register the member wallet key first")
		}
		envelopes := make(map[string]string, len(keys.Publications))
		for digest, public := range keys.Publications {
			raw, err := id.unwrap(s.Profile, public.Resource, public.Envelope)
			if err != nil {
				return err
			}
			envelopes[digest], err = wrap(s.Profile, public.Resource, keys.TargetKey, raw)
			clear(raw)
			if err != nil {
				return err
			}
		}
		request = management{Operation: "invite", Target: wallet, Envelopes: envelopes, Digest: current.Digest}
	}
	return id.manage(ctx, s.Profile, repoID, request, &struct{}{})
}

func (s Settings) publish(ctx context.Context, repoID string) (string, error) {
	current, err := s.repository(ctx, repoID)
	if err != nil {
		return "", err
	}
	if !s.testnetWritesAllowed() {
		return "", errors.New("Suite v5 publication requires local chain 31337 or the public 1439 testnet profile")
	}
	id, err := s.identity()
	if err != nil {
		return "", err
	}
	if current.Owner != common.HexToAddress(id.wallet) || current.Frozen {
		return "", errDenied
	}
	var keys audience
	if err = id.manage(ctx, s.Profile, repoID, management{Operation: "audience"}, &keys); err != nil {
		return "", err
	}
	repo, err := gitio.FromEnv()
	if err != nil {
		return "", err
	}
	tip := repo.ResolveRef(current.Ref)
	if tip == "" {
		return "", errors.New("local default branch is missing / 本地默认分支不存在")
	}
	pack, err := repo.PackFullHistory(ctx, tip, s.home)
	if err != nil {
		return "", err
	}
	defer pack.Close()
	packInfo := pack.Source()
	if packInfo.Size < 32 || packInfo.Size > maxBytes-28 {
		return "", errors.New("Suite v5 Git pack exceeds experiment bounds")
	}
	plaintext, err := os.ReadFile(packInfo.Path)
	if err != nil {
		return "", err
	}
	defer clear(plaintext)
	raw := make([]byte, 32)
	if _, err = rand.Read(raw); err != nil {
		return "", err
	}
	defer clear(raw)
	aead, err := gcm(raw)
	if err != nil {
		return "", err
	}
	resource, err := randomHex(16)
	if err != nil {
		return "", err
	}
	ciphertext, err := seal(s.Profile, resource, "payload", aead, plaintext)
	if err != nil {
		return "", err
	}
	payload := describe(ciphertext)
	draft := manifest{Schema: 1, Version: 5, Resource: resource, Kind: "git-pack", Repository: repoID, Ref: current.Ref, Commit: tip,
		Ciphertext: payload, Plaintext: describe(plaintext)}
	jsonBytes, err := json.Marshal(draft)
	if err != nil {
		return "", err
	}
	encrypted, err := seal(s.Profile, resource, "manifest", aead, jsonBytes)
	if err != nil {
		return "", err
	}
	entry := record{publication: publication{Resource: resource, Manifest: describe(encrypted)}, Payload: payload,
		Envelopes: make(map[string]string, len(keys.Keys)), BasedOn: current.Digest, Revision: current.Revision + 1}
	for wallet, key := range keys.Keys {
		entry.Envelopes[wallet], err = wrap(s.Profile, resource, key, raw)
		if err != nil {
			return "", err
		}
	}
	entry.Signature, err = id.signer.SignMessage(ctx, publicationMessage(s.Profile, entry.publication))
	if err != nil {
		return "", err
	}
	var writer *s3store.Store
	if s.Storage != nil {
		writer, err = s3store.NewWriter(*s.Storage)
		if err != nil {
			return "", err
		}
	} else if s.ObjectDir == "" {
		return "", errors.New("Suite v5 author requires a private store")
	}
	if err = s.put(ctx, writer, "packs", payload, ciphertext); err != nil {
		return "", err
	}
	if err = s.put(ctx, writer, "manifests", entry.Manifest, encrypted); err != nil {
		return "", err
	}
	// Store the envelopes first. The service will serve this record only after
	// the on-chain CAS selects its exact ciphertext digest and revision.
	if err = id.manage(ctx, s.Profile, repoID, management{Operation: "stage", Record: &entry}, &struct{}{}); err != nil {
		return "", err
	}
	decoded, err := hex.DecodeString(tip)
	if err != nil || len(decoded) != 20 {
		return "", errors.New("invalid SHA-1 Git tip")
	}
	commit := [20]byte(decoded)
	digest := common.HexToHash("0x" + entry.Manifest.SHA256)
	previous := common.HexToHash("0x" + current.Digest)
	if err = s.transact(ctx, current.suite, "updateRef", common.HexToHash(repoID), current.Ref, commit, digest,
		uint64(entry.Manifest.Size), current.Revision, previous); err != nil {
		return "", err
	}
	return tip, nil
}

func (s Settings) put(ctx context.Context, writer *s3store.Store, kind string, c commitment, data []byte) error {
	object := c.object(kind)
	if writer != nil {
		f, err := spool(ctx, s.home, data)
		if err != nil {
			return err
		}
		defer f.Close()
		receipt, err := writer.PutIfAbsent(ctx, object, f.Source())
		if err != nil {
			return err
		}
		if !receipt.Verified {
			return errors.New("Suite v5 write readback is unverified")
		}
		return nil
	}
	path := filepath.Join(s.ObjectDir, c.SHA256)
	if err := fileprotection.WriteFile(path, data); err != nil {
		return fmt.Errorf("write Suite v5 ciphertext: %w", err)
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return packstore.Check(ctx, file, object)
}

func spool(ctx context.Context, dir string, data []byte) (*packstore.File, error) {
	return packstore.Generate(ctx, dir, maxBytes, func(out io.Writer) error {
		_, err := out.Write(data)
		return err
	})
}

func (p Profile) publication(ctx context.Context, repoID string, current snapshot) (publication, error) {
	var entry publication
	req, err := http.NewRequestWithContext(ctx, "GET", p.Origin+"/publication/"+repoID, nil)
	if err != nil {
		return entry, err
	}
	res, err := httpClient.Do(req)
	if err != nil {
		return entry, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return entry, errors.New("Suite v5 publication unavailable")
	}
	if err = decodeJSON(res.Body, 4096, &entry); err != nil {
		return entry, err
	}
	if !resourcePattern.MatchString(entry.Resource) || !entry.Manifest.valid() || entry.Manifest != (commitment{current.Size, current.Digest}) ||
		!signedBy(strings.ToLower(current.Owner.Hex()), publicationMessage(p, entry), entry.Signature) {
		return entry, errors.New("Suite v5 publication does not match the verified ref")
	}
	return entry, nil
}

func (p Profile) decrypt(ctx context.Context, kind, resource, location string, c commitment, aead cipher.AEAD) ([]byte, error) {
	u, err := url.Parse(location)
	if err != nil || u.User != nil || u.Fragment != "" || !c.valid() {
		return nil, errors.New("invalid Suite v5 object location or commitment")
	}
	origin := u.Scheme + "://" + u.Host
	if (p.ObjectOrigin == "" && (origin != p.Origin || u.Path != "/objects/"+c.SHA256)) ||
		(p.ObjectOrigin != "" && (origin != p.ObjectOrigin || u.RawQuery == "")) {
		return nil, errors.New("Suite v5 object URL outside the configured origin")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
	if err != nil {
		return nil, errors.New("invalid Suite v5 object request")
	}
	req.Header.Set("Accept-Encoding", "identity")
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, errors.New("Suite v5 ciphertext download failed")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || (res.Header.Get("Content-Encoding") != "" && res.Header.Get("Content-Encoding") != "identity") {
		return nil, errors.New("Suite v5 ciphertext unavailable or link expired")
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, c.Size+1))
	if err != nil {
		return nil, errors.New("Suite v5 ciphertext download failed")
	}
	if describe(data) != c {
		return nil, errors.New("Suite v5 ciphertext integrity check failed")
	}
	plaintext, err := aead.Open(nil, data[:aead.NonceSize()], data[aead.NonceSize():], contextFor(p, resource, kind))
	if err != nil {
		return nil, errors.New("Suite v5 ciphertext authentication failed")
	}
	return plaintext, nil
}

func (s Settings) fetch(ctx context.Context, repoID string, current snapshot, repo *gitio.Repo) error {
	entry, err := s.publication(ctx, repoID, current)
	if err != nil {
		return err
	}
	id, err := s.identity()
	if err != nil {
		return err
	}
	var access access
	if err = id.authorize(ctx, s.Profile, entry.Resource, "read", "", "access", &access); err != nil {
		return err
	}
	if access.Manifest.commitment != entry.Manifest || access.Signature != entry.Signature {
		return errors.New("Suite v5 access does not match publication")
	}
	raw, err := id.unwrap(s.Profile, entry.Resource, access.Envelope)
	if err != nil {
		return err
	}
	defer clear(raw)
	aead, err := gcm(raw)
	if err != nil {
		return err
	}
	data, err := s.decrypt(ctx, "manifest", entry.Resource, access.Manifest.URL, entry.Manifest, aead)
	if err != nil {
		return err
	}
	var m manifest
	if err = strictjson.Decode(data, 1<<20, &m); err != nil {
		return err
	}
	if m.Schema != 1 || m.Version != 5 || m.Resource != entry.Resource || m.Kind != "git-pack" ||
		m.Repository != repoID || m.Ref != current.Ref || m.Commit != current.Commit {
		return errors.New("Suite v5 private manifest does not match the verified ref")
	}
	pack, err := s.decrypt(ctx, "payload", entry.Resource, access.PayloadURL, m.Ciphertext, aead)
	if err != nil {
		return err
	}
	defer clear(pack)
	if describe(pack) != m.Plaintext {
		return errors.New("Suite v5 plaintext integrity check failed")
	}
	// Verify the whole publication in a clean object database before importing
	// it into the destination, so previously fetched objects cannot hide gaps.
	f, err := spool(ctx, s.home, pack)
	if err != nil {
		return err
	}
	defer f.Close()
	staging, err := os.MkdirTemp(s.home, "v5-verify-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	init := exec.CommandContext(ctx, "git", "init", "--bare", "--quiet", "--object-format=sha1", staging)
	init.Env = gitio.IsolatedEnv()
	if err = init.Run(); err != nil {
		return fmt.Errorf("initialize Suite v5 Git verification: %w", err)
	}
	if err = (&gitio.Repo{GitDir: staging, Isolated: true}).IndexVerified(ctx, f, m.Plaintext.object("packs"), m.Commit); err != nil {
		return err
	}
	return repo.IndexPackVerified(ctx, f, m.Plaintext.object("packs"))
}
