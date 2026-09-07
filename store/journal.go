package store

import (
	"context"
	"sync"
	"time"

	"github.com/pkg/errors"
)

// JournalEntry is an owner-private diary entry.
type JournalEntry struct {
	UID            string   `json:"uid"`
	CreatorID      int32    `json:"creatorId"`
	EntryDate      string   `json:"entryDate"`
	Title          string   `json:"title"`
	Content        string   `json:"content"`
	Version        int64    `json:"version"`
	CreatedTs      int64    `json:"createdTs"`
	UpdatedTs      int64    `json:"updatedTs"`
	DeletedTs      int64    `json:"deletedTs"`
	AttachmentUIDs []string `json:"attachmentUids"`
}

// JournalRevision is an immutable content checkpoint.
type JournalRevision struct {
	JournalEntry
	RevisionUID   string `json:"revisionUid"`
	SourceVersion int64  `json:"sourceVersion"`
	Reason        string `json:"reason"`
}

// JournalMutation atomically changes a journal and records its idempotent receipt.
type JournalMutation struct {
	CreatorID       int32
	RequestID       string
	Operation       string // create, update, trash, restore, checkpoint, restore_revision, purge.
	UID             string
	ExpectedVersion int64
	EntryDate       string
	Title           string
	Content         string
	AttachmentUIDs  []string
	RevisionUID     string
	Checkpoint      bool
}

// JournalMutationResult records the original committed version without retaining plaintext.
type JournalMutationResult struct {
	UID       string `json:"uid"`
	Version   int64  `json:"version"`
	DeletedTs int64  `json:"deletedTs"`
	Purged    bool   `json:"purged"`
	Replayed  bool   `json:"replayed"`
}

// FindJournalEntries filters owner-scoped metadata.
type FindJournalEntries struct {
	CreatorID      int32
	StartDate      string
	EndDate        string
	Deleted        bool
	IncludeDeleted bool
	Search         string
	Limit          int
	Offset         int
}

// JournalAttachment is a private image with a durable upload reservation.
type JournalAttachment struct {
	UID         string `json:"uid"`
	CreatorID   int32  `json:"creatorId"`
	EntryUID    string `json:"entryUid"`
	Filename    string `json:"filename"`
	Type        string `json:"type"`
	Size        int64  `json:"size"`
	StorageType string `json:"storageType"`
	Reference   string `json:"reference"`
	Payload     string `json:"payload"`
	Status      string `json:"status"`
	CreatedTs   int64  `json:"createdTs"`
	ContentHash string `json:"contentHash"`
}

// JournalExportSnapshot contains one transactionally consistent owner snapshot.
type JournalExportSnapshot struct {
	Entries     []*JournalEntry
	Revisions   []*JournalRevision
	Attachments []*JournalAttachment
}

// JournalCleanup is a durable exact-object deletion receipt.
type JournalCleanup struct {
	JournalAttachment
	Attempts      int
	NextAttemptTs int64
}

var (
	ErrJournalNotFound        = errors.New("journal not found")
	ErrJournalConflict        = errors.New("journal version conflict")
	ErrJournalRequestMismatch = errors.New("journal request id reused with different parameters")
	ErrJournalPurged          = errors.New("ENTRY_PURGED")
	ErrJournalState           = errors.New("invalid journal state")
)

type journalOwnerLock struct {
	lifecycle sync.RWMutex
	mutation  sync.Mutex
}

func (s *Store) journalLock(owner int32) *journalOwnerLock {
	v, _ := s.journalLocks.LoadOrStore(owner, &journalOwnerLock{})
	lock, ok := v.(*journalOwnerLock)
	if !ok {
		panic("invalid journal owner lock")
	}
	return lock
}

// LockJournalExport protects exported objects against permanent deletion until release.
func (s *Store) LockJournalExport(owner int32) func() {
	l := s.journalLock(owner)
	l.lifecycle.RLock()
	return l.lifecycle.RUnlock
}

// JournalDateCounts returns active entry counts per date.
func (s *Store) JournalDateCounts(ctx context.Context, owner int32, start, end string) (map[string]int64, error) {
	rows, err := s.driver.GetDB().QueryContext(ctx, s.journalSQL("SELECT entry_date, COUNT(*) FROM journal_entry WHERE creator_id=? AND deleted_ts=0 AND entry_date>=? AND entry_date<=? GROUP BY entry_date"), owner, start, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]int64{}
	for rows.Next() {
		var date string
		var n int64
		if err := rows.Scan(&date, &n); err != nil {
			return nil, err
		}
		result[date] = n
	}
	return result, rows.Err()
}

// LockJournalExportContext waits for the owner lifecycle read lock until cancellation.
func (s *Store) LockJournalExportContext(ctx context.Context, owner int32) (func(), error) {
	lock := s.journalLock(owner)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if lock.lifecycle.TryRLock() {
			return lock.lifecycle.RUnlock, nil
		}
		timer := time.NewTimer(10 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
