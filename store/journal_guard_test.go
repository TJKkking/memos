package store

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	storepb "github.com/usememos/memos/proto/gen/store"
)

func TestJournalObjectGuard(t *testing.T) {
	data := t.TempDir()
	image := "journal/7/21ec98aa-9a8f-458c-a2a3-c7dc69b6f591.jpg"
	for _, name := range []string{image, strings.ToUpper(image), "assets/../" + image, filepath.Join(data, image)} {
		require.True(t, AttachmentReferencesJournal(data, &Attachment{StorageType: storepb.AttachmentStorageType_LOCAL, Reference: name}), name)
	}
	for _, name := range []string{"assets/" + image, "journal/photo.jpg", image + ".txt", filepath.Join(data, "..", image)} {
		require.False(t, AttachmentReferencesJournal(data, &Attachment{StorageType: storepb.AttachmentStorageType_LOCAL, Reference: name}), name)
	}
	object := &storepb.AttachmentPayload_S3Object{Key: image}
	remote := &Attachment{StorageType: storepb.AttachmentStorageType_S3, Payload: &storepb.AttachmentPayload{
		Payload: &storepb.AttachmentPayload_S3Object_{S3Object: object},
	}}
	require.True(t, AttachmentReferencesJournal(data, remote))
	object.Key = "assets/" + image
	require.False(t, AttachmentReferencesJournal(data, remote))
}
