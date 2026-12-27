package store

import (
	"path"
	"path/filepath"
	"regexp"
	"strings"

	storepb "github.com/usememos/memos/proto/gen/store"
)

// Reserve only the exact journal image layout. Older instances may already
// store unrelated ordinary attachments under a directory named "journal".
var journalImagePath = regexp.MustCompile(`(?i)^journal/[1-9][0-9]*/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|png|gif|webp)$`)

// IsJournalObjectPath reports whether a data-relative path or S3 key names
// a private journal image, including on case-insensitive filesystems.
func IsJournalObjectPath(name string) bool {
	return journalImagePath.MatchString(strings.TrimPrefix(path.Clean(filepath.ToSlash(name)), "/"))
}

// AttachmentReferencesJournal blocks ordinary attachment operations from
// using the journal's private object namespace, regardless of the memo ACL.
func AttachmentReferencesJournal(dataDir string, attachment *Attachment) bool {
	if attachment == nil {
		return false
	}
	switch attachment.StorageType {
	case storepb.AttachmentStorageType_LOCAL:
		name := filepath.FromSlash(attachment.Reference)
		if !filepath.IsAbs(name) {
			name = filepath.Join(dataDir, name)
		}
		rel, err := filepath.Rel(dataDir, name)
		return err == nil && IsJournalObjectPath(rel)
	case storepb.AttachmentStorageType_S3:
		return IsJournalObjectPath(attachment.Payload.GetS3Object().GetKey())
	default:
		return false
	}
}

// JournalStorageNamespace returns the storage registry's namespace fingerprint.
// A cleanup receipt must still refer to that same bucket after a restore or
// configuration change, even when an administrator reuses a storage ID.
func JournalStorageNamespace(target *storepb.Storage) string {
	return storageID(target)
}
