package test

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
	"uuid"

	"github.com/stretchr/testify/require"

	storepb "github.com/usememos/memos/proto/gen/store"
	"github.com/usememos/memos/store"
)

func journalFixture(t *testing.T) (context.Context, *store.Store, int32) {
	t.Helper()
	ctx := context.Background()
	s := NewTestingStore(ctx, t)
	t.Cleanup(func() { s.Close() })
	_, err := createTestingHostUser(ctx, s)
	require.NoError(t, err)
	u, err := createTestingUserWithRole(ctx, s, "journal-owner", store.RoleUser)
	require.NoError(t, err)
	return ctx, s, u.ID
}

func journalCreate(owner int32) *store.JournalMutation {
	return &store.JournalMutation{CreatorID: owner, UID: uuid.NewV4().String(), RequestID: uuid.NewV4().String(), Operation: "create", EntryDate: "2026-09-07", Title: "标题", Content: "私密日记"}
}

func nextJournalMutation(m *store.JournalMutation, operation string, version int64) *store.JournalMutation {
	n := *m
	n.RequestID = uuid.NewV4().String()
	n.Operation = operation
	n.ExpectedVersion = version
	return &n
}

func TestJournalMutationReplayCASAndTombstone(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	r, err := s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	require.EqualValues(t, 1, r.Version)
	replay, err := s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	require.True(t, replay.Replayed)
	different := *m
	different.Content = "changed"
	_, err = s.ApplyJournalMutation(ctx, &different)
	require.ErrorIs(t, err, store.ErrJournalRequestMismatch)
	_, err = s.ApplyJournalMutation(ctx, journalCreate(owner))
	require.NoError(t, err)
	entries, err := s.ListJournalEntries(ctx, &store.FindJournalEntries{CreatorID: owner})
	require.NoError(t, err)
	require.Len(t, entries, 2)
	require.Empty(t, entries[0].Content)
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			n := nextJournalMutation(m, "update", 1)
			n.Content = uuid.NewV4().String()
			_, err := s.ApplyJournalMutation(ctx, n)
			errs <- err
		})
	}
	wg.Wait()
	close(errs)
	success, conflict := 0, 0
	for err := range errs {
		if err == nil {
			success++
		} else {
			require.ErrorIs(t, err, store.ErrJournalConflict)
			conflict++
		}
	}
	require.Equal(t, 1, success)
	require.Equal(t, 1, conflict)
	replay, err = s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	require.EqualValues(t, 1, replay.Version)
	trash := nextJournalMutation(m, "trash", 2)
	_, err = s.ApplyJournalMutation(ctx, trash)
	require.NoError(t, err)
	purge := nextJournalMutation(m, "purge", 3)
	_, err = s.ApplyJournalMutation(ctx, purge)
	require.NoError(t, err)
	_, err = s.ApplyJournalMutation(ctx, m)
	require.ErrorIs(t, err, store.ErrJournalPurged)
	m.RequestID = uuid.NewV4().String()
	_, err = s.ApplyJournalMutation(ctx, m)
	require.ErrorIs(t, err, store.ErrJournalPurged)
	replay, err = s.ApplyJournalMutation(ctx, purge)
	require.NoError(t, err)
	require.True(t, replay.Purged)
	require.True(t, replay.Replayed)
}

func TestJournalHistoryImagesAndUserDeletionRollback(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	a := &store.JournalAttachment{UID: uuid.NewV4().String(), CreatorID: owner, EntryUID: m.UID, Filename: "test.png", Type: "image/png", Size: 12, StorageType: "LOCAL", Reference: "journal/test.png", ContentHash: "digest"}
	_, err := s.ReserveJournalAttachment(ctx, a)
	require.NoError(t, err)
	require.NoError(t, s.CompleteJournalAttachment(ctx, owner, a.UID))
	m.AttachmentUIDs = []string{a.UID}
	_, err = s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	update := nextJournalMutation(m, "update", 1)
	update.Content = "新版本"
	update.AttachmentUIDs = nil
	update.Checkpoint = true
	_, err = s.ApplyJournalMutation(ctx, update)
	require.NoError(t, err)
	revisions, err := s.ListJournalRevisions(ctx, owner, m.UID)
	require.NoError(t, err)
	require.Len(t, revisions, 2)
	var original *store.JournalRevision
	for _, r := range revisions {
		if r.SourceVersion == 1 {
			original = r
		}
	}
	require.NotNil(t, original)
	require.Equal(t, []string{a.UID}, original.AttachmentUIDs)
	require.ErrorIs(t, s.CancelJournalAttachment(ctx, owner, a.UID), store.ErrJournalState)
	restore := nextJournalMutation(m, "restore_revision", 2)
	restore.RevisionUID = original.RevisionUID
	_, err = s.ApplyJournalMutation(ctx, restore)
	require.NoError(t, err)
	e, err := s.GetJournalEntry(ctx, owner, m.UID)
	require.NoError(t, err)
	require.Equal(t, m.Content, e.Content)
	require.Equal(t, m.AttachmentUIDs, e.AttachmentUIDs)
	_, err = s.GetJournalEntry(ctx, owner+999, m.UID)
	require.ErrorIs(t, err, store.ErrJournalNotFound)
	failctx := store.WithDeleteUserFailpoint(ctx, store.DeleteUserFailpointBeforeCommit)
	_, err = s.DeleteUser(failctx, &store.DeleteUser{ID: owner})
	require.Error(t, err)
	_, err = s.GetJournalEntry(ctx, owner, m.UID)
	require.NoError(t, err)
	cleanup, err := s.ListJournalCleanup(ctx, 10)
	require.NoError(t, err)
	require.Empty(t, cleanup)
	_, err = s.DeleteUser(ctx, &store.DeleteUser{ID: owner})
	require.NoError(t, err)
	_, err = s.GetJournalEntry(ctx, owner, m.UID)
	require.ErrorIs(t, err, store.ErrJournalNotFound)
	cleanup, err = s.ListJournalCleanup(ctx, 10)
	require.NoError(t, err)
	require.Len(t, cleanup, 1)
	require.Equal(t, a.Reference, cleanup[0].Reference)
	require.NoError(t, s.FinishJournalCleanup(ctx, a.UID, false))
	cleanup, err = s.ListJournalCleanup(ctx, 10)
	require.NoError(t, err)
	require.Empty(t, cleanup)
	require.NoError(t, s.FinishJournalCleanup(ctx, a.UID, true))
}

func TestJournalTransactionFailureAndExportLifecycle(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	failctx := store.WithDeleteUserFailpoint(ctx, store.DeleteUserFailpointBeforeCommit)
	_, err := s.ApplyJournalMutation(failctx, m)
	require.Error(t, err)
	_, err = s.GetJournalEntry(ctx, owner, m.UID)
	require.ErrorIs(t, err, store.ErrJournalNotFound)
	_, err = s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	_, err = s.ApplyJournalMutation(ctx, nextJournalMutation(m, "trash", 1))
	require.NoError(t, err)
	unlock := s.LockJournalExport(owner)
	snapshot, err := s.ExportJournalSnapshot(ctx, &store.FindJournalEntries{CreatorID: owner, IncludeDeleted: true}, true)
	require.NoError(t, err)
	require.Len(t, snapshot.Entries, 1)
	require.Equal(t, m.Content, snapshot.Entries[0].Content)
	done := make(chan error, 1)
	go func() { _, err := s.ApplyJournalMutation(ctx, nextJournalMutation(m, "purge", 2)); done <- err }()
	select {
	case <-done:
		t.Fatal("purge passed active export lock")
	case <-time.After(30 * time.Millisecond):
	}
	unlock()
	require.NoError(t, <-done)
}

func TestJournalMigrationRestartRejectsUnknownLedger(t *testing.T) {
	ctx, s, _ := journalFixture(t)
	before, err := s.GetInstanceBasicSetting(ctx)
	require.NoError(t, err)
	require.NoError(t, s.MigrateJournal(ctx))
	after, err := s.GetInstanceBasicSetting(ctx)
	require.NoError(t, err)
	require.Equal(t, before.SchemaVersion, after.SchemaVersion)
	_, err = s.GetDriver().GetDB().ExecContext(ctx, "UPDATE journal_schema_migration SET status='failed' WHERE version=1")
	require.NoError(t, err)
	require.Error(t, s.MigrateJournal(ctx))
	_, err = s.GetDriver().GetDB().ExecContext(ctx, "UPDATE journal_schema_migration SET status='applied',checksum='changed' WHERE version=1")
	require.NoError(t, err)
	require.Error(t, s.MigrateJournal(ctx))
}

func TestJournalUpgradeAndFreshParity(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	tables := []string{"journal_attachment_ref", "journal_revision", "journal_attachment", "journal_mutation", "journal_file_cleanup", "journal_setting", "journal_entry", "journal_schema_migration"}
	for _, table := range tables {
		_, err := s.GetDriver().GetDB().ExecContext(ctx, "DROP TABLE "+table)
		require.NoError(t, err)
	}
	before, err := s.GetInstanceBasicSetting(ctx)
	require.NoError(t, err)
	require.NoError(t, s.MigrateJournal(ctx))
	require.NoError(t, s.MigrateJournal(ctx))
	after, err := s.GetInstanceBasicSetting(ctx)
	require.NoError(t, err)
	require.Equal(t, before.SchemaVersion, after.SchemaVersion)
	_, err = s.ApplyJournalMutation(ctx, journalCreate(owner))
	require.NoError(t, err)
	// No ledger means partial schemas must not be silently adopted.
	_, err = s.GetDriver().GetDB().ExecContext(ctx, "DELETE FROM journal_schema_migration")
	require.NoError(t, err)
	require.Error(t, s.MigrateJournal(ctx))
}

func TestJournalInvalidImageBindingRollsBackEntry(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	m.AttachmentUIDs = []string{uuid.NewV4().String()}
	_, err := s.ApplyJournalMutation(ctx, m)
	require.ErrorIs(t, err, store.ErrJournalState)
	_, err = s.GetJournalEntry(ctx, owner, m.UID)
	require.ErrorIs(t, err, store.ErrJournalNotFound)
	m.AttachmentUIDs = nil
	_, err = s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	a := &store.JournalAttachment{UID: uuid.NewV4().String(), CreatorID: owner, EntryUID: uuid.NewV4().String(), Filename: "one.png", Type: "image/png", Reference: "journal/one.png", StorageType: "LOCAL", ContentHash: "a"}
	_, err = s.ReserveJournalAttachment(ctx, a)
	require.NoError(t, err)
	require.NoError(t, s.CompleteJournalAttachment(ctx, owner, a.UID))
	update := nextJournalMutation(m, "update", 1)
	update.AttachmentUIDs = []string{a.UID}
	_, err = s.ApplyJournalMutation(ctx, update)
	require.ErrorIs(t, err, store.ErrJournalState)
	require.NoError(t, s.CancelJournalAttachment(ctx, owner, a.UID))
	_, err = s.ReserveJournalAttachment(ctx, a)
	require.ErrorIs(t, err, store.ErrJournalState)
	e, err := s.GetJournalEntry(ctx, owner, m.UID)
	require.NoError(t, err)
	require.EqualValues(t, 1, e.Version)
}

func TestJournalInterruptedInitializationRecovery(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	_, err := s.GetDriver().GetDB().ExecContext(ctx, "UPDATE journal_schema_migration SET status='applying' WHERE version=1")
	require.NoError(t, err)
	require.Error(t, s.MigrateJournal(ctx))
	require.NoError(t, s.RecoverEmptyJournalMigration(ctx))
	require.NoError(t, s.MigrateJournal(ctx))
	_, err = s.ApplyJournalMutation(ctx, journalCreate(owner))
	require.NoError(t, err)
	_, err = s.GetDriver().GetDB().ExecContext(ctx, "UPDATE journal_schema_migration SET status='failed' WHERE version=1")
	require.NoError(t, err)
	require.Error(t, s.RecoverEmptyJournalMigration(ctx))
	entries, err := s.ListJournalEntries(ctx, &store.FindJournalEntries{CreatorID: owner})
	require.NoError(t, err)
	require.Len(t, entries, 1)
}

func TestJournalStreamingExportCancellation(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	_, err := s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	entries, revisions := 0, 0
	require.NoError(t, s.StreamJournalSnapshot(ctx, &store.FindJournalEntries{CreatorID: owner}, true, func(e *store.JournalEntry) error { entries++; require.Equal(t, m.Content, e.Content); return nil }, func(r *store.JournalRevision) error { revisions++; require.Equal(t, m.Content, r.Content); return nil }, nil))
	require.Equal(t, 1, entries)
	require.Equal(t, 1, revisions)
	canceled, cancel := context.WithCancel(ctx)
	err = s.StreamJournalSnapshot(canceled, &store.FindJournalEntries{CreatorID: owner}, true, func(_ *store.JournalEntry) error { cancel(); return canceled.Err() }, nil, nil)
	require.ErrorIs(t, err, context.Canceled)
	_, err = s.ApplyJournalMutation(ctx, nextJournalMutation(m, "update", 1))
	require.NoError(t, err)
}

func TestJournalStagingSweepPreservesBoundImages(t *testing.T) {
	ctx, s, owner := journalFixture(t)
	m := journalCreate(owner)
	bound := &store.JournalAttachment{UID: uuid.NewV4().String(), CreatorID: owner, EntryUID: m.UID, Filename: "bound.png", Type: "image/png", StorageType: "LOCAL", Reference: "journal/bound.png", ContentHash: "bound"}
	staged := &store.JournalAttachment{UID: uuid.NewV4().String(), CreatorID: owner, EntryUID: uuid.NewV4().String(), Filename: "staged.png", Type: "image/png", StorageType: "LOCAL", Reference: "journal/staged.png", ContentHash: "staged"}
	for _, a := range []*store.JournalAttachment{bound, staged} {
		_, err := s.ReserveJournalAttachment(ctx, a)
		require.NoError(t, err)
		require.NoError(t, s.CompleteJournalAttachment(ctx, owner, a.UID))
	}
	m.AttachmentUIDs = []string{bound.UID}
	_, err := s.ApplyJournalMutation(ctx, m)
	require.NoError(t, err)
	_, err = s.GetDriver().GetDB().ExecContext(ctx, "UPDATE journal_attachment SET created_ts=1")
	require.NoError(t, err)
	require.NoError(t, s.SweepJournalStaging(ctx))
	_, err = s.GetJournalAttachment(ctx, owner, bound.UID)
	require.NoError(t, err)
	_, err = s.GetJournalAttachment(ctx, owner, staged.UID)
	require.ErrorIs(t, err, store.ErrJournalNotFound)
	cleanup, err := s.ListJournalCleanup(ctx, 100)
	require.NoError(t, err)
	require.Len(t, cleanup, 1)
	require.Equal(t, staged.UID, cleanup[0].UID)
}

func TestJournalSQLiteConcurrentBackgroundWrites(t *testing.T) {
	if getDriverFromEnv() != "sqlite" {
		t.Skip("SQLite deferred transaction regression")
	}
	ctx, s, owner := journalFixture(t)
	background, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for background.Err() == nil {
			_, _ = s.GetDriver().GetDB().ExecContext(background, "UPDATE journal_schema_migration SET applied_ts=applied_ts+1 WHERE version=1")
			time.Sleep(200 * time.Microsecond)
		}
	}()
	defer func() { cancel(); <-done }()
	for range 30 {
		m := journalCreate(owner)
		ack, err := s.ApplyJournalMutation(ctx, m)
		require.NoError(t, err)
		require.EqualValues(t, 1, ack.Version)
		replay, err := s.ApplyJournalMutation(ctx, m)
		require.NoError(t, err)
		require.True(t, replay.Replayed)
	}
	entries, err := s.ListJournalEntries(ctx, &store.FindJournalEntries{CreatorID: owner})
	require.NoError(t, err)
	require.Len(t, entries, 30)
}

func TestJournalMigrationRejectsIncompleteBackup(t *testing.T) {
	ctx, s, _ := journalFixture(t)
	_, err := s.GetDriver().GetDB().ExecContext(ctx, "DROP TABLE journal_revision")
	require.NoError(t, err)
	require.ErrorContains(t, s.Migrate(ctx), "journal table journal_revision missing")
}

func TestJournalImageCannotBeDeletedAsOrdinaryAttachment(t *testing.T) {
	ctx, s, _ := journalFixture(t)
	name := "journal/1/" + uuid.NewV4().String() + ".png"
	file := filepath.Join(s.GetDataDir(), name)
	require.NoError(t, os.MkdirAll(filepath.Dir(file), 0700))
	require.NoError(t, os.WriteFile(file, []byte("private"), 0600))
	attachment := &store.Attachment{StorageType: storepb.AttachmentStorageType_LOCAL, Reference: name}
	require.ErrorContains(t, s.DeleteAttachmentStorage(ctx, attachment), "journal object")
	require.FileExists(t, file)
}
