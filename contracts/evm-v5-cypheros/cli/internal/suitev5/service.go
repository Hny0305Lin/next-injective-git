package suitev5

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/fileprotection"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packmanifest"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore/s3store"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/strictjson"
)

const maxMembers = 64

type repositoryState struct {
	Members map[string]bool   `json:"members"`
	Records map[string]record `json:"records"`
}

type serviceState struct {
	ChainID      uint64                     `json:"chainId"`
	Directory    string                     `json:"directory"`
	Accounts     map[string]string          `json:"accounts"`
	Repositories map[string]repositoryState `json:"repositories"`
}

type pendingChallenge struct {
	challenge
	request signedRequest
	keyHash string
}

type service struct {
	settings Settings
	state    serviceState
	path     string
	bundle   []byte
	cloud    *s3store.Store
	key      [32]byte
	now      func() time.Time
	pending  map[string]pendingChallenge
	mu       sync.Mutex
}

func newService(s Settings, bundle []byte) (*service, error) {
	svc := &service{settings: s, bundle: bundle, now: time.Now, path: filepath.Join(s.home, "suite-v5-service.json"),
		pending: make(map[string]pendingChallenge),
		state:   serviceState{s.ChainID, s.Directory, make(map[string]string), make(map[string]repositoryState)}}
	data, err := os.ReadFile(svc.path)
	if err == nil {
		if err = json.Unmarshal(data, &svc.state); err != nil {
			return nil, err
		}
		if svc.state.ChainID != s.ChainID || svc.state.Directory != s.Directory || svc.state.Accounts == nil || svc.state.Repositories == nil {
			return nil, errors.New("Suite v5 authorization state belongs to another profile")
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if _, err = rand.Read(svc.key[:]); err != nil {
		return nil, err
	}
	if s.Storage != nil {
		svc.cloud, err = s3store.NewReader(*s.Storage)
		if err != nil {
			return nil, err
		}
	} else if s.ObjectDir == "" {
		return nil, errors.New("Suite v5 service requires a private store")
	}
	return svc, nil
}

func (s *service) save(state serviceState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err = fileprotection.WriteFile(s.path, data); err != nil {
		return err
	}
	s.state = state
	return nil
}

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	origin := r.Header.Get("Origin")
	scheme, _, _ := strings.Cut(s.settings.Origin, "://")
	allowedOrigin := s.settings.Origin
	if s.settings.WebOrigin != "" {
		allowedOrigin = s.settings.WebOrigin
		w.Header().Add("Vary", "Origin")
	}
	if scheme+"://"+r.Host != s.settings.Origin || (origin != "" && origin != allowedOrigin) {
		respond(w, nil, errDenied)
		return
	}
	u := r.URL.Path
	api := u == "/api/challenge" || u == "/api/access" || u == "/api/manage"
	if s.settings.WebOrigin != "" && origin == allowedOrigin {
		w.Header().Set("Access-Control-Allow-Origin", allowedOrigin)
		if r.Method == http.MethodOptions && api && r.Header.Get("Access-Control-Request-Method") == http.MethodPost {
			w.Header().Add("Vary", "Access-Control-Request-Method")
			w.Header().Set("Access-Control-Allow-Methods", http.MethodPost)
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if r.Method == http.MethodGet {
		switch {
		case u == "/":
			if s.bundle != nil {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = io.WriteString(w, webPage)
				return
			}
		case u == "/mode1.mjs":
			if s.bundle != nil {
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
				_, _ = w.Write(s.bundle)
				return
			}
		case u == "/profile":
			respond(w, s.settings.Profile, nil)
			return
		case strings.HasPrefix(u, "/objects/") && s.cloud == nil:
			s.serveObject(w, r)
			return
		case strings.HasPrefix(u, "/publication/"):
			s.mu.Lock()
			defer s.mu.Unlock()
			repoID := strings.TrimPrefix(u, "/publication/")
			current, err := s.settings.repository(ctx, repoID)
			if err != nil {
				respond(w, nil, err)
				return
			}
			entry, ok := s.state.Repositories[repoID].Records[current.Digest]
			if !ok || !matches(entry, current) {
				respond(w, nil, errors.New("Suite v5 publication unavailable"))
				return
			}
			respond(w, entry.publication, nil)
			return
		}
	}
	if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" || !api {
		http.NotFound(w, r)
		return
	}
	var input signedRequest
	if err := decodeJSON(r.Body, 128<<10, &input); err != nil {
		respond(w, nil, errDenied)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch u {
	case "/api/challenge":
		result, err := s.issue(input)
		respond(w, result, err)
	case "/api/access":
		if input.Action != "read" || input.Body != "" || !s.verify(input) {
			respond(w, nil, errDenied)
			return
		}
		result, err := s.read(ctx, input)
		respond(w, result, err)
	case "/api/manage":
		if input.Action == "read" || !s.verify(input) {
			respond(w, nil, errDenied)
			return
		}
		result, err := s.manage(ctx, input)
		respond(w, result, err)
	}
}

func respond(w http.ResponseWriter, result any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, errDenied) {
			code = http.StatusForbidden
		}
		w.WriteHeader(code)
		result = map[string]string{"error": err.Error()}
	}
	_ = json.NewEncoder(w).Encode(result)
}

func (s *service) issue(input signedRequest) (challenge, error) {
	action, digest, manage := strings.Cut(input.Action, "/")
	validManage := manage && packmanifest.ValidDigest(digest) && ((action == "register" && input.Resource == strings.Repeat("0", 32)) ||
		(action != "register" && repoPattern.MatchString(input.Resource)))
	if !addressPattern.MatchString(input.Wallet) || !(validManage || input.Action == "read" && resourcePattern.MatchString(input.Resource)) ||
		input.Body != "" || input.Nonce != "" || input.Signature != "" {
		return challenge{}, errDenied
	}
	_, hash, err := parsePublic(input.PublicKey)
	if err != nil {
		return challenge{}, err
	}
	now := s.now()
	for nonce, item := range s.pending {
		if item.Expires <= now.UnixMilli() {
			delete(s.pending, nonce)
		}
	}
	if len(s.pending) >= 512 {
		return challenge{}, errors.New("too many Suite v5 wallet challenges")
	}
	nonce, err := randomHex(32)
	if err != nil {
		return challenge{}, err
	}
	c := challenge{nonce, now.Add(time.Minute).UnixMilli()}
	s.pending[nonce] = pendingChallenge{c, input, hash}
	return c, nil
}

func (s *service) verify(input signedRequest) bool {
	pending, ok := s.pending[input.Nonce]
	delete(s.pending, input.Nonce)
	expected := pending.request
	return ok && pending.Expires > s.now().UnixMilli() && input.Resource == expected.Resource &&
		input.Wallet == expected.Wallet && input.PublicKey == expected.PublicKey && input.Action == expected.Action &&
		signedBy(input.Wallet, message(s.settings.Profile, input, pending.keyHash, pending.challenge), input.Signature)
}

func (s *service) read(ctx context.Context, input signedRequest) (access, error) {
	var result access
	if s.state.Accounts[input.Wallet] != input.PublicKey {
		return result, errDenied
	}
	for repoID, private := range s.state.Repositories {
		var found bool
		for _, item := range private.Records {
			if item.Resource == input.Resource {
				found = true
				break
			}
		}
		if !found {
			continue
		}
		current, err := s.settings.repository(ctx, repoID)
		if err != nil {
			return result, err
		}
		entry := private.Records[current.Digest]
		owner := strings.ToLower(current.Owner.Hex())
		if !matches(entry, current) || entry.Resource != input.Resource ||
			(input.Wallet != owner && !private.Members[input.Wallet]) || entry.Envelopes[input.Wallet] == "" {
			return result, errDenied
		}
		result.Manifest.commitment = entry.Manifest
		result.Signature = entry.Signature
		result.Envelope = entry.Envelopes[input.Wallet]
		result.Manifest.URL, err = s.link(ctx, "manifests", entry.Manifest)
		if err != nil {
			return access{}, err
		}
		result.PayloadURL, err = s.link(ctx, "packs", entry.Payload)
		return result, err
	}
	return result, errDenied
}

func matches(entry record, current snapshot) bool {
	return current.Revision > 0 && entry.Revision == current.Revision &&
		entry.Manifest == (commitment{current.Size, current.Digest}) && resourcePattern.MatchString(entry.Resource)
}

func (s *service) manage(ctx context.Context, input signedRequest) (any, error) {
	raw, err := encoding.DecodeString(input.Body)
	if err != nil {
		return nil, errDenied
	}
	var operation management
	if err = strictjson.Decode(raw, 96<<10, &operation); err != nil || input.Action != operation.Operation+"/"+packmanifest.Digest(raw) {
		return nil, errDenied
	}
	if operation.Operation == "register" {
		existing := s.state.Accounts[input.Wallet]
		if existing != "" && existing != input.PublicKey {
			return nil, errDenied
		}
		if existing == "" {
			next := s.state
			next.Accounts = cloneMap(next.Accounts)
			next.Accounts[input.Wallet] = input.PublicKey
			if err := s.save(next); err != nil {
				return nil, err
			}
		}
		return struct{}{}, nil
	}
	if s.state.Accounts[input.Wallet] != input.PublicKey {
		return nil, errDenied
	}
	current, err := s.settings.repository(ctx, input.Resource)
	if err != nil {
		return nil, err
	}
	if strings.ToLower(current.Owner.Hex()) != input.Wallet || current.Frozen {
		return nil, errDenied
	}
	next := s.state
	next.Repositories = cloneMap(next.Repositories)
	repo := next.Repositories[input.Resource]
	repo.Members, repo.Records = cloneMap(repo.Members), cloneMap(repo.Records)
	keys := map[string]string{input.Wallet: input.PublicKey}
	for wallet := range repo.Members {
		keys[wallet] = next.Accounts[wallet]
	}

	switch operation.Operation {
	case "audience":
		result := audience{Keys: keys}
		if operation.Target != "" {
			result.TargetKey = next.Accounts[operation.Target]
			result.Publications = make(map[string]publicationKey)
			for digest, entry := range mutablePublications(repo, current) {
				result.Publications[digest] = publicationKey{entry.Envelopes[input.Wallet], entry.Resource}
			}
		}
		return result, nil
	case "stage":
		entry := operation.Record
		if entry == nil || !entry.Manifest.valid() || !entry.Payload.valid() ||
			entry.Manifest.object("manifests").Validate() != nil || !resourcePattern.MatchString(entry.Resource) ||
			entry.BasedOn != current.Digest || current.Revision == ^uint64(0) || entry.Revision != current.Revision+1 ||
			len(keys) != len(entry.Envelopes) || !signedBy(input.Wallet, publicationMessage(s.settings.Profile, entry.publication), entry.Signature) {
			return nil, errors.New("Suite v5 publication conflicts with current ref or audience")
		}
		for wallet := range keys {
			if !validEnvelope(entry.Envelopes[wallet]) {
				return nil, errDenied
			}
		}
		for _, other := range next.Repositories {
			for _, item := range other.Records {
				if item.Resource == entry.Resource {
					return nil, errors.New("duplicate Suite v5 publication resource")
				}
			}
		}
		repo.Records[entry.Manifest.SHA256] = *entry
	case "invite":
		if !matches(repo.Records[current.Digest], current) || operation.Digest != current.Digest || next.Accounts[operation.Target] == "" ||
			operation.Target == input.Wallet || (!repo.Members[operation.Target] && len(keys) >= maxMembers) {
			return nil, errDenied
		}
		publications := mutablePublications(repo, current)
		if len(publications) != len(operation.Envelopes) {
			return nil, errors.New("Suite v5 publication changed while inviting; retry")
		}
		for digest, entry := range publications {
			envelope := operation.Envelopes[digest]
			if !validEnvelope(envelope) {
				return nil, errDenied
			}
			entry.Envelopes = cloneMap(entry.Envelopes)
			entry.Envelopes[operation.Target] = envelope
			repo.Records[digest] = entry
		}
		repo.Members[operation.Target] = true
	case "revoke":
		if !addressPattern.MatchString(operation.Target) || operation.Target == input.Wallet {
			return nil, errDenied
		}
		delete(repo.Members, operation.Target)
		for digest, entry := range repo.Records {
			if entry.Envelopes[operation.Target] != "" {
				entry.Envelopes = cloneMap(entry.Envelopes)
				delete(entry.Envelopes, operation.Target)
				repo.Records[digest] = entry
			}
		}
	default:
		return nil, errDenied
	}
	next.Repositories[input.Resource] = repo
	if err = s.save(next); err != nil {
		return nil, err
	}
	return struct{}{}, nil
}

// An invitation may race a valid ref update whose envelopes are already
// staged. Wrap both the current and eligible staged versions or fail the change.
func mutablePublications(repo repositoryState, current snapshot) map[string]record {
	entries := make(map[string]record)
	for digest, entry := range repo.Records {
		if matches(entry, current) || (entry.BasedOn == current.Digest && entry.Revision == current.Revision+1) {
			entries[digest] = entry
		}
	}
	return entries
}

func cloneMap[K comparable, V any](source map[K]V) map[K]V {
	target := make(map[K]V, len(source))
	for key, value := range source {
		target[key] = value
	}
	return target
}

func validEnvelope(value string) bool {
	raw, err := encoding.DecodeString(value)
	return err == nil && len(raw) == 384 && encoding.EncodeToString(raw) == value
}

func (s *service) token(object, expires string) []byte {
	mac := hmac.New(sha256.New, s.key[:])
	_, _ = io.WriteString(mac, object+"/"+expires)
	return mac.Sum(nil)
}

func (s *service) link(ctx context.Context, kind string, c commitment) (string, error) {
	if s.cloud != nil {
		return s.cloud.PresignPrivateGET(ctx, c.object(kind))
	}
	expires := strconv.FormatInt(s.now().Add(30*time.Second).UnixMilli(), 10)
	return fmt.Sprintf("%s/objects/%s?expires=%s&token=%x", s.settings.Origin, c.SHA256, expires, s.token(c.SHA256, expires)), nil
}

func (s *service) serveObject(w http.ResponseWriter, r *http.Request) {
	digest := strings.TrimPrefix(r.URL.Path, "/objects/")
	expires := r.URL.Query().Get("expires")
	deadline, err := strconv.ParseInt(expires, 10, 64)
	token, tokenErr := hex.DecodeString(r.URL.Query().Get("token"))
	if err != nil || deadline <= s.now().UnixMilli() || tokenErr != nil || !packmanifest.ValidDigest(digest) ||
		!hmac.Equal(token, s.token(digest, expires)) {
		respond(w, nil, errors.Join(errDenied, errors.New("invalid or expired object link")))
		return
	}
	file, err := os.Open(filepath.Join(s.settings.ObjectDir, digest))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	_, _ = io.Copy(w, io.LimitReader(file, maxBytes+1))
}

func (s Settings) Serve(ctx context.Context, bundle []byte) error {
	origin, _ := url.Parse(s.Origin)
	addr := origin.Host
	if s.WebOrigin != "" {
		if s.Storage == nil || !loopback("http://"+s.Listen) || bundle != nil {
			return errors.New("public Suite v5 service requires private cloud storage, a loopback listen address and a separately hosted Web page / 公网 Suite v5 服务需要私有云存储、回环监听地址和独立托管的网页")
		}
		addr = s.Listen
	}
	if _, err := s.repositoryChain(ctx); err != nil {
		return err
	}
	handler, err := newService(s, bundle)
	if err != nil {
		return err
	}
	server := &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 35 * time.Second,
		WriteTimeout: 45 * time.Second, IdleTimeout: time.Minute}
	return server.ListenAndServe()
}

func writeWebPage(w io.Writer, p Profile) error {
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	page := strings.Replace(webPage, `<script type="module" src="/mode1.mjs">`,
		`<script type="application/json" id="suite-v5-profile">`+string(raw)+`</script><script type="module" src="./mode1.mjs">`, 1)
	_, err = io.WriteString(w, page)
	return err
}

const webPage = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>igit Suite v5 私有仓库</title>
<style>
body { font: 16px system-ui,sans-serif; margin: 3rem auto; padding: 0 1.25rem; max-width: 56rem; color: #172130; }
form, label { display: grid; gap: .6rem; } form { gap: 1rem; } input,button { font: inherit; padding: .45rem; } 
.actions { display: flex; gap: .75rem; flex-wrap: wrap; } pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f3f5f8; padding: 1rem; }
#files { display: grid; justify-items: start; gap: .4rem; margin: 1rem 0; } #files button { text-align: left; }
</style>
<h1>Suite v5 私有仓库</h1>
<p id="directory"></p>
<form>
<label>仓库 ID<input name="repository" required pattern="0x[0-9a-f]{64}"></label>
<label>本地读取密钥<input name="key" type="file" accept="application/json"></label>
<div class="actions"><button type="submit" value="register" formnovalidate>生成并登记读取密钥</button><button type="submit" value="read">用钱包签名读取</button></div>
</form>
<p id="status" role="status"></p><p id="repository"></p><nav id="files" aria-label="仓库文件"></nav><pre id="content" hidden></pre>
<script type="module" src="/mode1.mjs"></script></html>`
