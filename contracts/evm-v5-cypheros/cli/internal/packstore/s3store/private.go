package s3store

import (
	"context"
	"strings"
	"time"

	"github.com/Hny0305Lin/next-injective-git/cli/internal/packstore"
	"github.com/Hny0305Lin/next-injective-git/cli/internal/storageconfig"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func ValidatePrivateProfile(p storageconfig.Profile) error {
	if p.PublicReadBase != "" || p.CredentialRef == nil || !strings.HasSuffix(p.Prefix, "/suite-v5") {
		return storageconfig.ErrConfig
	}
	return p.Validate()
}

// PresignPrivateGET exposes one short-lived read using the configured GET-only role.
func (s *Store) PresignPrivateGET(ctx context.Context, object packstore.Object) (string, error) {
	if ValidatePrivateProfile(s.profile) != nil || s.client == nil || s.writable {
		return "", packstore.Fail(packstore.Auth, "private-presign")
	}
	key, err := s.key(object)
	if err != nil {
		return "", err
	}
	result, err := s3.NewPresignClient(s.client).PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.profile.Bucket), Key: aws.String(key),
	}, s3.WithPresignExpires(30*time.Second))
	if err != nil {
		return "", classified(ctx, "private-presign", err)
	}
	return result.URL, nil
}
