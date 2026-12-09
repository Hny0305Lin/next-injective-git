package suitev5

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestValidObjectLinkExpiresWithoutChangingToken(t *testing.T) {
	objects := t.TempDir()
	settings := Settings{Profile: Profile{Origin: "http://127.0.0.1:47394"}, ObjectDir: objects, home: t.TempDir()}
	handler, err := newService(settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("ciphertext fixture")
	object := describe(data)
	if err := os.WriteFile(filepath.Join(objects, object.SHA256), data, 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	handler.now = func() time.Time { return now }
	url, err := handler.link(context.Background(), "packs", object)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, url, nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Body.String() != string(data) {
		t.Fatalf("valid link response: %d", response.Code)
	}
	now = now.Add(30 * time.Second)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatalf("expired link response: %d", response.Code)
	}
}

func TestPublicProfileAndServiceOrigin(t *testing.T) {
	profile := Profile{Version: 5, ChainID: 1439, Directory: "0x1234567890123456789012345678901234567890",
		RPC: "https://rpc.example.com", Origin: "https://auth.example.com",
		WebOrigin: "https://git.example.com", ObjectOrigin: "https://objects.example.com"}
	if err := profile.validate(); err != nil {
		t.Fatal(err)
	}
	author := Profile{Version: 5, ChainID: 1439, Directory: profile.Directory,
		RPC: profile.RPC, Origin: "http://127.0.0.1:47394", ObjectOrigin: profile.ObjectOrigin}
	if err := author.validate(); err != nil || !author.testnetWritesAllowed() {
		t.Fatalf("private testnet author profile rejected: %v", err)
	}
	for _, invalid := range []Profile{
		{Version: 5, ChainID: 1439, Directory: profile.Directory, RPC: profile.RPC, Origin: profile.Origin},
		{Version: 5, ChainID: 1439, Directory: profile.Directory, RPC: profile.RPC, Origin: author.Origin},
		{Version: 5, ChainID: 1439, Directory: profile.Directory, RPC: profile.RPC, Origin: "http://0.0.0.0:47394", ObjectOrigin: profile.ObjectOrigin},
		{Version: 5, ChainID: 1, Directory: profile.Directory, RPC: profile.RPC, Origin: profile.Origin,
			WebOrigin: profile.WebOrigin, ObjectOrigin: profile.ObjectOrigin},
		{Version: 5, ChainID: 1439, Directory: profile.Directory, RPC: profile.RPC, Origin: profile.Origin,
			WebOrigin: profile.WebOrigin + "/", ObjectOrigin: profile.ObjectOrigin},
	} {
		if invalid.validate() == nil {
			t.Fatalf("accepted invalid profile: %+v", invalid)
		}
	}
	handler := &service{settings: Settings{Profile: profile}}
	for _, tc := range []struct {
		method, host, origin, route string
		status                      int
		cors                        string
	}{
		{http.MethodGet, "auth.example.com", "", "/profile", http.StatusOK, ""},
		{http.MethodGet, "auth.example.com", profile.WebOrigin, "/profile", http.StatusOK, profile.WebOrigin},
		{http.MethodGet, "auth.example.com", "https://other.example.com", "/profile", http.StatusForbidden, ""},
		{http.MethodGet, "other.example.com", profile.WebOrigin, "/profile", http.StatusForbidden, ""},
		{http.MethodOptions, "auth.example.com", profile.WebOrigin, "/api/access", http.StatusNoContent, profile.WebOrigin},
		{http.MethodOptions, "auth.example.com", "https://other.example.com", "/api/access", http.StatusForbidden, ""},
		{http.MethodOptions, "auth.example.com", profile.WebOrigin, "/unknown", http.StatusNotFound, profile.WebOrigin},
	} {
		request := httptest.NewRequest(tc.method, "http://"+tc.host+tc.route, nil)
		request.Header.Set("Origin", tc.origin)
		request.Header.Set("Access-Control-Request-Method", http.MethodPost)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if cors := response.Header().Get("Access-Control-Allow-Origin"); response.Code != tc.status || cors != tc.cors {
			t.Errorf("%s %s%s origin %q: status %d, CORS %q", tc.method, tc.host, tc.route, tc.origin, response.Code, cors)
		}
	}
}
