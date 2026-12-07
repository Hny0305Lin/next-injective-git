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
