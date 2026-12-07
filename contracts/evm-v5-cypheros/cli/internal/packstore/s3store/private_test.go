package s3store

import (
	"context"
	"net/url"
	"strings"
	"testing"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore"
)

func TestPrivateCiphertextUploadAndPresign(t *testing.T) {
	ctx := context.Background()
	for _, provider := range []string{"aws-s3", "cloudflare-r2"} {
		t.Run(provider, func(t *testing.T) {
			store, fake := fakeStore(t, provider)
			store.profile.Prefix = "fixture/suite-v5"
			src, object := source(t, []byte("encrypted fixture only"))
			if _, err := store.PresignPrivateGET(ctx, object); err == nil {
				t.Fatal("public profile or writer allowed to issue a private link")
			}
			store.profile.PublicReadBase = ""
			if err := ValidatePrivateProfile(store.profile); err != nil {
				t.Fatal(err)
			}
			if _, err := store.PresignPrivateGET(ctx, object); err == nil {
				t.Fatal("writer accepted as a signing role")
			}
			fake.putStatuses = []int{503, 200}
			receipt, err := store.PutIfAbsent(ctx, object, src)
			if err != nil || !receipt.Verified || !strings.HasPrefix(receipt.Key, "fixture/suite-v5/") {
				t.Fatalf("ciphertext not written and read back: %v %v", receipt, err)
			}
			if len(fake.requests) != 3 || !strings.HasPrefix(fake.requests[0], "PUT ") ||
				!strings.HasPrefix(fake.requests[1], "PUT ") || !strings.HasPrefix(fake.requests[2], "GET ") {
				t.Fatalf("expected retry and readback, got %v", fake.requests)
			}
			fake.getTransform = func(data []byte) []byte { data[0] ^= 1; return data }
			_, err = store.PutIfAbsent(ctx, object, src)
			code(t, err, packstore.Integrity)
			store.writable = false
			t.Setenv(store.profile.CredentialRef.AccessKeyEnv, "FAKE_READER")
			t.Setenv(store.profile.CredentialRef.SecretKeyEnv, "FAKE_READER_SECRET")
			reader, err := NewReader(store.profile)
			if err != nil {
				t.Fatal(err)
			}
			location, err := reader.PresignPrivateGET(ctx, object)
			if err != nil {
				t.Fatal(err)
			}
			u, err := url.Parse(location)
			if err != nil {
				t.Fatal(err)
			}
			endpoint, _ := store.profile.Endpoint()
			q := u.Query()
			if u.Scheme+"://"+u.Host != endpoint || u.Path != "/fixture-bucket/"+receipt.Key ||
				q.Get("X-Amz-Expires") != "30" || !strings.HasPrefix(q.Get("X-Amz-Credential"), "FAKE_READER/") ||
				q.Get("X-Amz-Signature") == "" || q.Get("X-Amz-SignedHeaders") != "host" {
				t.Fatal("incorrect object, lifetime, endpoint or signing scope")
			}
			_, err = reader.PutIfAbsent(ctx, object, src)
			code(t, err, packstore.Auth)
		})
	}
}
