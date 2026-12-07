package suitev5

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/chain"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/config"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/fileprotection"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packmanifest"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/strictjson"
	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

const maxBytes = 32 << 20

var errDenied = errors.New("access denied / 访问被拒绝")
var encoding = base64.RawURLEncoding.Strict()

type commitment struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

func describe(data []byte) commitment {
	return commitment{int64(len(data)), packmanifest.Digest(data)}
}

func (c commitment) valid() bool {
	return c.Size >= 29 && c.Size <= maxBytes && packmanifest.ValidDigest(c.SHA256)
}
func (c commitment) object(kind string) packstore.Object {
	return packstore.Object{Kind: kind, Size: c.Size, SHA256: c.SHA256}
}

type manifest struct {
	Schema     int        `json:"schema"`
	Version    int        `json:"suiteVersion"`
	Resource   string     `json:"resource"`
	Kind       string     `json:"kind"`
	Repository string     `json:"repository"`
	Ref        string     `json:"ref"`
	Commit     string     `json:"commit"`
	Ciphertext commitment `json:"ciphertext"`
	Plaintext  commitment `json:"plaintext"`
}

type publication struct {
	Resource  string     `json:"resource"`
	Manifest  commitment `json:"manifest"`
	Signature string     `json:"signature"`
}

type record struct {
	publication
	Payload   commitment        `json:"payload"`
	Envelopes map[string]string `json:"envelopes"`
	BasedOn   string            `json:"basedOn"`
	Revision  uint64            `json:"revision"`
}

type access struct {
	Manifest struct {
		commitment
		URL string `json:"url"`
	} `json:"manifest"`
	PayloadURL string `json:"payloadUrl"`
	Signature  string `json:"signature"`
	Envelope   string `json:"envelope"`
}

type signedRequest struct {
	Resource  string `json:"resource"`
	Wallet    string `json:"wallet"`
	PublicKey string `json:"publicKey"`
	Action    string `json:"action"`
	Nonce     string `json:"nonce,omitempty"`
	Signature string `json:"signature,omitempty"`
	Body      string `json:"body,omitempty"`
}

type challenge struct {
	Nonce   string `json:"nonce"`
	Expires int64  `json:"expires"`
}

type management struct {
	Operation string            `json:"operation"`
	Target    string            `json:"target,omitempty"`
	Envelopes map[string]string `json:"envelopes,omitempty"`
	Digest    string            `json:"digest,omitempty"`
	Record    *record           `json:"record,omitempty"`
}

type publicationKey struct {
	Envelope string `json:"envelope"`
	Resource string `json:"resource"`
}

type audience struct {
	Keys         map[string]string         `json:"keys"`
	TargetKey    string                    `json:"targetKey,omitempty"`
	Publications map[string]publicationKey `json:"publications,omitempty"`
}

type identity struct {
	signer  *chain.EVMKeystoreSigner
	wallet  string
	public  string
	private *rsa.PrivateKey
}

type encryptionFile struct {
	PublicKey  string `json:"publicKey"`
	PrivateKey string `json:"privateKey"`
}

func (s Settings) signer() *chain.EVMKeystoreSigner {
	return chain.NewEVMKeystoreSigner(config.Config{KeyName: s.KeyName, EVMKeystoreDir: filepath.Join(s.home, "keystore")})
}

func (s Settings) identity() (identity, error) {
	signer := s.signer()
	address, err := signer.EVMAddress()
	if err != nil {
		return identity{}, err
	}
	wallet := strings.ToLower(address.Hex())
	path := filepath.Join(s.home, "v5-key-"+wallet+".json")
	if err = fileprotection.ValidateFile(path); err != nil {
		return identity{}, fmt.Errorf("load protected Suite v5 encryption key (igit v5 key): %w", err)
	}
	file, err := os.Open(path)
	if err != nil {
		return identity{}, err
	}
	defer file.Close()
	var input encryptionFile
	if err = decodeJSON(file, 8192, &input); err != nil {
		return identity{}, err
	}
	public, _, err := parsePublic(input.PublicKey)
	if err != nil {
		return identity{}, err
	}
	raw, err := encoding.DecodeString(input.PrivateKey)
	if err != nil {
		return identity{}, err
	}
	defer clear(raw)
	value, err := x509.ParsePKCS8PrivateKey(raw)
	if err != nil {
		return identity{}, err
	}
	private, ok := value.(*rsa.PrivateKey)
	if !ok || !private.PublicKey.Equal(public) {
		return identity{}, errors.New("Suite v5 RSA key pair mismatch")
	}
	return identity{signer, wallet, input.PublicKey, private}, nil
}

func (s Settings) newIdentity() (string, error) {
	address, err := s.signer().EVMAddress()
	if err != nil {
		return "", err
	}
	path := filepath.Join(s.home, "v5-key-"+strings.ToLower(address.Hex())+".json")
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return "", errors.New("Suite v5 encryption key already exists or is inaccessible")
	}
	private, err := rsa.GenerateKey(rand.Reader, 3072)
	if err != nil {
		return "", err
	}
	pub, err := x509.MarshalPKIXPublicKey(&private.PublicKey)
	if err != nil {
		return "", err
	}
	raw, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	data, err := json.Marshal(encryptionFile{encoding.EncodeToString(pub), encoding.EncodeToString(raw)})
	if err != nil {
		return "", err
	}
	defer clear(data)
	// A concurrent key command cannot replace an existing wallet binding.
	reserved, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	if err = reserved.Close(); err == nil {
		err = fileprotection.WriteFile(path, data)
	}
	if err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return path, nil
}

func parsePublic(value string) (*rsa.PublicKey, string, error) {
	raw, err := encoding.DecodeString(value)
	if err != nil || len(value) > 700 || encoding.EncodeToString(raw) != value {
		return nil, "", errDenied
	}
	parsed, err := x509.ParsePKIXPublicKey(raw)
	if err != nil {
		return nil, "", errDenied
	}
	key, ok := parsed.(*rsa.PublicKey)
	if !ok || key.N.BitLen() != 3072 || key.E != 65537 {
		return nil, "", errDenied
	}
	return key, packmanifest.Digest(raw), nil
}

func contextFor(p Profile, resource, kind string) []byte {
	data, _ := json.Marshal([]any{"igit-v5", p.ChainID, p.Directory, resource, kind})
	return data
}

func randomHex(n int) (string, error) {
	raw := make([]byte, n)
	_, err := rand.Read(raw)
	return hex.EncodeToString(raw), err
}

func message(p Profile, r signedRequest, keyHash string, c challenge) string {
	return strings.Join([]string{"igit Suite v5 read (local experiment)", p.Origin, strconv.FormatUint(p.ChainID, 10),
		p.Directory, r.Wallet, keyHash, r.Resource, c.Nonce, strconv.FormatInt(c.Expires, 10), r.Action}, "\n")
}

func publicationMessage(p Profile, r publication) string {
	return strings.Join([]string{"igit Suite v5 publication (local experiment)", strconv.FormatUint(p.ChainID, 10),
		p.Directory, r.Resource, r.Manifest.SHA256, strconv.FormatInt(r.Manifest.Size, 10)}, "\n")
}

func signedBy(wallet, message, signature string) bool {
	sig, err := hex.DecodeString(strings.TrimPrefix(signature, "0x"))
	if err != nil || len(sig) != 65 {
		return false
	}
	if sig[64] == 27 || sig[64] == 28 {
		sig[64] -= 27
	}
	pub, err := crypto.SigToPub(accounts.TextHash([]byte(message)), sig)
	return err == nil && crypto.PubkeyToAddress(*pub) == common.HexToAddress(wallet)
}

func wrap(p Profile, resource, public string, raw []byte) (string, error) {
	key, _, err := parsePublic(public)
	if err != nil {
		return "", err
	}
	out, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, key, raw, contextFor(p, resource, "key"))
	return encoding.EncodeToString(out), err
}

func (id identity) unwrap(p Profile, resource, envelope string) ([]byte, error) {
	data, err := encoding.DecodeString(envelope)
	if err != nil {
		return nil, err
	}
	key, err := rsa.DecryptOAEP(sha256.New(), rand.Reader, id.private, data, contextFor(p, resource, "key"))
	if err != nil || len(key) != 32 {
		return nil, errDenied
	}
	return key, nil
}

func seal(p Profile, resource, kind string, aead cipher.AEAD, data []byte) ([]byte, error) {
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, data, contextFor(p, resource, kind)), nil
}

func gcm(raw []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(raw)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (p Profile) post(ctx context.Context, route string, body any, result any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", p.Origin+"/api/"+route, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		var detail struct{ Error string }
		if json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&detail) == nil && detail.Error != "" {
			return errors.New(detail.Error)
		}
		return fmt.Errorf("Suite v5 service returned HTTP %d", res.StatusCode)
	}
	return decodeJSON(res.Body, 256<<10, result)
}

func (id identity) authorize(ctx context.Context, p Profile, resource, action, body, route string, result any) error {
	r := signedRequest{Resource: resource, Wallet: id.wallet, PublicKey: id.public, Action: action}
	_, hash, err := parsePublic(id.public)
	if err != nil {
		return err
	}
	var c challenge
	if err = p.post(ctx, "challenge", r, &c); err != nil {
		return err
	}
	if !packmanifest.ValidDigest(c.Nonce) || c.Expires <= time.Now().UnixMilli() || c.Expires > time.Now().Add(65*time.Second).UnixMilli() {
		return errors.New("invalid Suite v5 wallet challenge")
	}
	r.Nonce, r.Body = c.Nonce, body
	r.Signature, err = id.signer.SignMessage(ctx, message(p, r, hash, c))
	if err != nil {
		return err
	}
	return p.post(ctx, route, r, result)
}

func (id identity) manage(ctx context.Context, p Profile, repo string, request management, result any) error {
	data, err := json.Marshal(request)
	if err != nil {
		return err
	}
	return id.authorize(ctx, p, repo, request.Operation+"/"+packmanifest.Digest(data), encoding.EncodeToString(data), "manage", result)
}

func decodeJSON(r io.Reader, limit int, target any) error {
	data, err := io.ReadAll(io.LimitReader(r, int64(limit)+1))
	if err != nil {
		return err
	}
	return strictjson.Decode(data, limit, target)
}
