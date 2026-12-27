package store

import (
	"context"
	"database/sql"
	"time"
)

const journalAttachmentColumns = "uid,creator_id,entry_uid,filename,mime_type,size,storage_type,reference,payload,status,created_ts,content_hash"

func (s *Store) journalAttachment(ctx context.Context, q journalQuerier, owner int32, uid string) (*JournalAttachment, error) {
	a := &JournalAttachment{}
	err := q.QueryRowContext(ctx, s.journalSQL("SELECT "+journalAttachmentColumns+" FROM journal_attachment WHERE creator_id=? AND uid=?"), owner, uid).Scan(&a.UID, &a.CreatorID, &a.EntryUID, &a.Filename, &a.Type, &a.Size, &a.StorageType, &a.Reference, &a.Payload, &a.Status, &a.CreatedTs, &a.ContentHash)
	if err == sql.ErrNoRows {
		return nil, ErrJournalNotFound
	}
	return a, err
}

// GetJournalAttachment resolves only the owner's private image metadata.
func (s *Store) GetJournalAttachment(ctx context.Context, owner int32, uid string) (*JournalAttachment, error) {
	return s.journalAttachment(ctx, s.driver.GetDB(), owner, uid)
}

// ReserveJournalAttachment registers an exact object before any physical upload.
func (s *Store) ReserveJournalAttachment(ctx context.Context, a *JournalAttachment) (*JournalAttachment, error) {
	l := s.journalLock(a.CreatorID)
	l.mutation.Lock()
	defer l.mutation.Unlock()
	old, err := s.GetJournalAttachment(ctx, a.CreatorID, a.UID)
	if err == nil {
		if old.EntryUID != a.EntryUID || old.ContentHash != a.ContentHash || old.Size != a.Size || old.Type != a.Type || old.Filename != a.Filename {
			return nil, ErrJournalRequestMismatch
		}
		return old, nil
	}
	if err != ErrJournalNotFound {
		return nil, err
	}
	var exists int
	if err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM "+s.journalUserTable()+" WHERE id=?"), a.CreatorID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists != 1 {
		return nil, ErrJournalNotFound
	}
	if err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM journal_mutation WHERE creator_id=? AND entry_uid=? AND purged=1"), a.CreatorID, a.EntryUID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists != 0 {
		return nil, ErrJournalPurged
	}
	if err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM journal_file_cleanup WHERE uid=?"), a.UID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists != 0 {
		return nil, ErrJournalState
	}
	var entryOwner int32
	err = s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT creator_id FROM journal_entry WHERE uid=?"), a.EntryUID).Scan(&entryOwner)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if err == nil && entryOwner != a.CreatorID {
		return nil, ErrJournalNotFound
	}
	a.Status = "UPLOADING"
	a.CreatedTs = time.Now().Unix()
	_, err = s.driver.GetDB().ExecContext(ctx, s.journalSQL("INSERT INTO journal_attachment("+journalAttachmentColumns+") VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"), a.UID, a.CreatorID, a.EntryUID, a.Filename, a.Type, a.Size, a.StorageType, a.Reference, a.Payload, a.Status, a.CreatedTs, a.ContentHash)
	return a, err
}

// CompleteJournalAttachment makes a durable upload eligible for binding.
func (s *Store) CompleteJournalAttachment(ctx context.Context, owner int32, uid string) error {
	l := s.journalLock(owner)
	l.mutation.Lock()
	defer l.mutation.Unlock()
	a, err := s.GetJournalAttachment(ctx, owner, uid)
	if err != nil {
		return err
	}
	if a.Status == "READY" || a.Status == "BOUND" {
		return nil
	}
	if a.Status != "UPLOADING" {
		return ErrJournalState
	}
	_, err = s.driver.GetDB().ExecContext(ctx, s.journalSQL("UPDATE journal_attachment SET status='READY' WHERE uid=? AND creator_id=? AND status='UPLOADING'"), uid, owner)
	return err
}

// CancelJournalAttachment queues only a never-bound upload for exact physical deletion.
func (s *Store) CancelJournalAttachment(ctx context.Context, owner int32, uid string) error {
	l := s.journalLock(owner)
	l.lifecycle.Lock()
	defer l.lifecycle.Unlock()
	l.mutation.Lock()
	defer l.mutation.Unlock()
	return s.cancelJournalAttachmentTx(ctx, owner, uid)
}

func (s *Store) cancelJournalAttachmentTx(ctx context.Context, owner int32, uid string) error {
	tx, err := s.driver.GetDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if s.profile.Driver == "sqlite" {
		if _, err = tx.ExecContext(ctx, "UPDATE journal_schema_migration SET version=version WHERE version=1"); err != nil {
			return err
		}
	}
	a, err := s.journalAttachment(ctx, tx, owner, uid)
	if err != nil {
		return err
	}
	if a.Status == "BOUND" {
		return ErrJournalState
	}
	res, err := tx.ExecContext(ctx, s.journalSQL("DELETE FROM journal_attachment WHERE uid=? AND creator_id=? AND status IN ('UPLOADING','READY') AND NOT EXISTS (SELECT 1 FROM journal_attachment_ref WHERE attachment_uid=?)"), uid, owner, uid)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrJournalState
	}
	if _, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_file_cleanup(uid,creator_id,storage_type,reference,payload) VALUES(?,?,?,?,?)"), a.UID, a.CreatorID, a.StorageType, a.Reference, a.Payload); err != nil {
		return err
	}
	return tx.Commit()
}

// SweepJournalStaging queues abandoned uploads after seven days without touching bound images.
func (s *Store) SweepJournalStaging(ctx context.Context) error {
	rows, err := s.driver.GetDB().QueryContext(ctx, s.journalSQL("SELECT creator_id,uid FROM journal_attachment WHERE status IN ('READY','UPLOADING') AND created_ts<? LIMIT 100"), time.Now().Add(-7*24*time.Hour).Unix())
	if err != nil {
		return err
	}
	type target struct {
		owner int32
		uid   string
	}
	defer rows.Close()
	targets := []target{}
	for rows.Next() {
		var t target
		if err = rows.Scan(&t.owner, &t.uid); err != nil {
			return err
		}
		targets = append(targets, t)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, t := range targets {
		if err = s.CancelJournalAttachment(ctx, t.owner, t.uid); err != nil && err != ErrJournalState && err != ErrJournalNotFound {
			return err
		}
	}
	return nil
}

// ListJournalCleanup returns exact objects due for retry independently of deleted accounts.
func (s *Store) ListJournalCleanup(ctx context.Context, limit int) ([]*JournalCleanup, error) {
	if limit < 1 || limit > 1000 {
		limit = 100
	}
	rows, err := s.driver.GetDB().QueryContext(ctx, s.journalSQL("SELECT uid,creator_id,storage_type,reference,payload,attempts,next_attempt_ts FROM journal_file_cleanup WHERE next_attempt_ts<=? ORDER BY next_attempt_ts,uid LIMIT ?"), time.Now().Unix(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*JournalCleanup{}
	for rows.Next() {
		c := &JournalCleanup{}
		if err = rows.Scan(&c.UID, &c.CreatorID, &c.StorageType, &c.Reference, &c.Payload, &c.Attempts, &c.NextAttemptTs); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// FinishJournalCleanup acknowledges deletion or schedules a bounded retry without discarding its locator.
func (s *Store) FinishJournalCleanup(ctx context.Context, uid string, success bool) error {
	if success {
		_, err := s.driver.GetDB().ExecContext(ctx, s.journalSQL("DELETE FROM journal_file_cleanup WHERE uid=?"), uid)
		return err
	}
	_, err := s.driver.GetDB().ExecContext(ctx, s.journalSQL("UPDATE journal_file_cleanup SET attempts=attempts+1,next_attempt_ts=? WHERE uid=?"), time.Now().Add(time.Minute).Unix(), uid)
	return err
}
