package changes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
)

const (
	manifestProtocolVersion = 1
	manifestSchemaVersion   = 1
)

// EnsureManifest fetches manifest.json from the bucket. When it does not exist,
// it creates and uploads an initial manifest with epoch=1. When it already
// exists, its epoch is preserved verbatim (never reset to 1).
func EnsureManifest(ctx context.Context, client s3.API, uid string) (protocol.Manifest, error) {
	body, err := client.GetObject(ctx, s3.ManifestKey())
	if err != nil {
		if !errors.Is(err, s3.ErrNotFound) {
			return protocol.Manifest{}, err
		}
		m := protocol.Manifest{
			V:             manifestProtocolVersion,
			UID:           uid,
			Epoch:         1,
			SchemaVersion: manifestSchemaVersion,
			BootstrapKey:  "",
			UpdatedAt:     time.Now().Unix(),
		}
		if err := putManifestJSON(ctx, client, m); err != nil {
			return protocol.Manifest{}, err
		}
		return m, nil
	}

	var m protocol.Manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return protocol.Manifest{}, fmt.Errorf("changes: parse existing manifest.json: %w", err)
	}
	if m.V != manifestProtocolVersion || m.SchemaVersion != manifestSchemaVersion {
		return protocol.Manifest{}, fmt.Errorf("changes: unsupported manifest version v=%d schemaVersion=%d (require v=%d, schemaVersion=%d); sync stopped",
			m.V, m.SchemaVersion, manifestProtocolVersion, manifestSchemaVersion)
	}
	return m, nil
}

// SaveManifest updates m.UpdatedAt and uploads m to manifest.json without
// touching its epoch.
func SaveManifest(ctx context.Context, client s3.API, m protocol.Manifest) error {
	m.UpdatedAt = time.Now().Unix()
	return putManifestJSON(ctx, client, m)
}

func putManifestJSON(ctx context.Context, client s3.API, m protocol.Manifest) error {
	data, err := json.Marshal(m)
	if err != nil {
		return fmt.Errorf("changes: marshal manifest.json: %w", err)
	}
	if _, err := client.PutObject(ctx, s3.ManifestKey(), data, "application/json"); err != nil {
		return fmt.Errorf("changes: put manifest.json: %w", err)
	}
	return nil
}
