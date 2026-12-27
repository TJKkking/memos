package api

import (
	"io"
	"testing"
	"uuid"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protojson"

	"github.com/usememos/memos/internal/testutil/fakes3"
	storepb "github.com/usememos/memos/proto/gen/store"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

func TestJournalS3StorageChangeAndAccountCleanup(t *testing.T) {
	s := newIntegrationService(t)
	_, err := s.Store.CreateUser(t.Context(), &store.User{Username: "keeper", Role: store.RoleAdmin})
	require.NoError(t, err)
	ctx, owner := journalTestOwner(t, s)
	ownerID := auth.GetUserClaims(ctx).UserID
	fake := fakes3.New(t, "original", "replacement")
	named := func(id, bucket string) *storepb.Storage {
		return &storepb.Storage{
			Id: id, Type: storepb.StorageType_STORAGE_TYPE_S3,
			Config: &storepb.Storage_S3Config{S3Config: fake.Config(bucket)},
		}
	}
	configure := func(targets ...*storepb.Storage) {
		t.Helper()
		_, err := s.Store.UpsertInstanceSetting(ctx, &storepb.InstanceSetting{
			Key: storepb.InstanceSettingKey_STORAGE,
			Value: &storepb.InstanceSetting_StorageSetting{StorageSetting: &storepb.InstanceStorageSetting{
				DefaultStorageId: targets[0].Id, Storages: targets,
			}},
		})
		require.NoError(t, err)
	}
	first, second := named("first", "original"), named("second", "replacement")
	configure(first)
	payload, err := journalStoragePayload(first)
	require.NoError(t, err)
	require.NotContains(t, payload, first.GetS3Config().AccessKeyId)
	require.NotContains(t, payload, first.GetS3Config().AccessKeySecret)
	uid := uuid.NewV4().String()
	a, err := s.Store.ReserveJournalAttachment(ctx, &store.JournalAttachment{
		UID: uid, CreatorID: ownerID, EntryUID: uuid.NewV4().String(), Filename: "private.png",
		StorageType: "S3", Type: "image/png", Size: 5, ContentHash: "test-hash",
		Reference: "journal/" + owner + "/" + uid + ".png", Payload: payload,
	})
	require.NoError(t, err)
	require.NoError(t, s.writeJournalImage(ctx, a, []byte("image")))
	require.NoError(t, s.Store.CompleteJournalAttachment(ctx, ownerID, uid))
	require.NoError(t, fake.PutObject("replacement", a.Reference, a.Type, []byte("keep")))

	// A missing registry entry and a reused ID must both fail closed.
	for _, target := range []*storepb.Storage{second, named(first.Id, "replacement")} {
		configure(target)
		_, err = s.openJournalImage(ctx, a)
		require.Error(t, err)
		require.Error(t, s.removeJournalImage(ctx, a))
	}

	legacyConfig, err := protojson.Marshal(first.GetS3Config())
	require.NoError(t, err)
	first.GetS3Config().AccessKeySecret = "rotated-secret"
	configure(second, first)
	for _, locator := range []string{payload, string(legacyConfig)} {
		image := *a
		image.Payload = locator
		reader, err := s.openJournalImage(ctx, &image)
		require.NoError(t, err)
		body, err := io.ReadAll(reader)
		require.NoError(t, reader.Close())
		require.NoError(t, err)
		require.Equal(t, "image", string(body))
	}

	_, err = s.Store.DeleteUser(ctx, &store.DeleteUser{ID: ownerID})
	require.NoError(t, err)
	s.cleanJournalFiles(ctx)
	_, err = fake.GetObject("original", a.Reference)
	require.Error(t, err)
	kept, err := fake.GetObject("replacement", a.Reference)
	require.NoError(t, err)
	require.Equal(t, "keep", string(kept))
}

func TestJournalReservedPathsRejectOrdinaryAttachments(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	uid := uuid.NewV4().String()
	path := "journal/" + owner + "/" + uid + ".png"
	image := &store.JournalAttachment{UID: uid, CreatorID: auth.GetUserClaims(ctx).UserID, Reference: path, StorageType: "LOCAL"}
	require.NoError(t, s.writeJournalImage(ctx, image, []byte("private")))
	_, err := s.GetAttachmentBlob(ctx, &store.Attachment{StorageType: storepb.AttachmentStorageType_LOCAL, Reference: path})
	require.ErrorContains(t, err, "attachment not found")
}
