package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/errors"
)

func journalHash(value any) string {
	b, _ := json.Marshal(value)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}
func (s *Store) journalCheckpoint(ctx context.Context, tx *sql.Tx, e *JournalEntry, reason string, force bool) error {
	state := journalHash([]any{e.EntryDate, e.Title, e.Content, e.AttachmentUIDs})
	var prev string
	var ts int64
	err := tx.QueryRowContext(ctx, s.journalSQL("SELECT state_hash,created_ts FROM journal_revision WHERE entry_uid=? ORDER BY source_version DESC,revision_uid DESC LIMIT 1"), e.UID).Scan(&prev, &ts)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	nowSec := time.Now().Unix()
	if prev == state || (!force && err == nil && nowSec-ts < 300) {
		return nil
	}
	rid := uuid.NewString()
	_, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_revision(revision_uid,entry_uid,creator_id,source_version,entry_date,title,content,reason,created_ts,state_hash) VALUES(?,?,?,?,?,?,?,?,?,?)"), rid, e.UID, e.CreatorID, e.Version, e.EntryDate, e.Title, e.Content, reason, nowSec, state)
	if err != nil {
		return err
	}
	for _, id := range e.AttachmentUIDs {
		if _, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_attachment_ref(entry_uid,attachment_uid,revision_uid) VALUES(?,?,?)"), e.UID, id, rid); err != nil {
			return err
		}
	}
	return nil
}
func (s *Store) journalBind(ctx context.Context, tx *sql.Tx, e *JournalEntry) error {
	if len(e.AttachmentUIDs) > 50 {
		return ErrJournalState
	}
	seen := map[string]bool{}
	for _, id := range e.AttachmentUIDs {
		if seen[id] {
			return ErrJournalState
		}
		seen[id] = true
		result, err := tx.ExecContext(ctx, s.journalSQL("UPDATE journal_attachment SET status='BOUND' WHERE uid=? AND creator_id=? AND entry_uid=? AND status IN ('READY','BOUND')"), id, e.CreatorID, e.UID)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			// MySQL reports changed rows rather than matched rows for already-bound images.
			var n int
			if err := tx.QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM journal_attachment WHERE uid=? AND creator_id=? AND entry_uid=? AND status='BOUND'"), id, e.CreatorID, e.UID).Scan(&n); err != nil {
				return err
			}
			if n != 1 {
				return ErrJournalState
			}
		}
	}
	if _, err := tx.ExecContext(ctx, s.journalSQL("DELETE FROM journal_attachment_ref WHERE entry_uid=? AND revision_uid=''"), e.UID); err != nil {
		return err
	}
	for _, id := range e.AttachmentUIDs {
		if _, err := tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_attachment_ref(entry_uid,attachment_uid,revision_uid) VALUES(?,?,'')"), e.UID, id); err != nil {
			return err
		}
	}
	return nil
}

// ApplyJournalMutation applies CAS and idempotency together with history and image references.
func (s *Store) ApplyJournalMutation(ctx context.Context, m *JournalMutation) (*JournalMutationResult, error) {
	l := s.journalLock(m.CreatorID)
	if m.Operation == "purge" {
		l.lifecycle.Lock()
		defer l.lifecycle.Unlock()
	}
	l.mutation.Lock()
	defer l.mutation.Unlock()
	// A different owner or a Memo runner can write between a deferred SQLite
	// transaction's read and write. Retry the whole rolled-back transaction,
	// including the original request receipt check, never a single statement.
	for attempt := 0; ; attempt++ {
		result, err := s.applyJournalMutationAttempt(ctx, m)
		if err == nil || s.profile.Driver != "sqlite" || !journalSQLiteBusy(err) || attempt >= 6 {
			return result, err
		}
		timer := time.NewTimer(time.Duration(10*(1<<attempt)) * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
func journalSQLiteBusy(err error) bool {
	var coded interface{ Code() int }
	return errors.As(err, &coded) && (coded.Code()&255 == 5 || coded.Code()&255 == 6)
}
func (s *Store) applyJournalMutationAttempt(ctx context.Context, m *JournalMutation) (*JournalMutationResult, error) {
	tx, err := s.driver.GetDB().BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Reserve SQLite's writer before the first snapshot read. database/sql does
	// not expose BEGIN IMMEDIATE per transaction; this no-op module-local write
	// provides the same lock ordering without changing global driver behavior.
	if s.profile.Driver == "sqlite" {
		if _, err = tx.ExecContext(ctx, "UPDATE journal_schema_migration SET version=version WHERE version=1"); err != nil {
			return nil, err
		}
	}
	var owner int32
	if err = tx.QueryRowContext(ctx, s.journalSQL("SELECT id FROM "+s.journalUserTable()+" WHERE id=?"), m.CreatorID).Scan(&owner); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrJournalNotFound
		}
		return nil, err
	}
	return s.applyJournalMutationTx(ctx, tx, m)
}
func (s *Store) applyJournalMutationTx(ctx context.Context, tx *sql.Tx, m *JournalMutation) (*JournalMutationResult, error) {
	// A tombstone wins even over a historical success receipt.
	var purged int
	if err := tx.QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM journal_mutation WHERE creator_id=? AND entry_uid=? AND purged=1"), m.CreatorID, m.UID).Scan(&purged); err != nil {
		return nil, err
	}
	if purged > 0 {
		if m.Operation != "purge" {
			return nil, ErrJournalPurged
		}
	}
	hash := journalHash(m)
	var oldHash string
	result := &JournalMutationResult{}
	var p int
	err := tx.QueryRowContext(ctx, s.journalSQL("SELECT request_hash,entry_uid,result_version,deleted_ts,purged FROM journal_mutation WHERE creator_id=? AND request_id=?"), m.CreatorID, m.RequestID).Scan(&oldHash, &result.UID, &result.Version, &result.DeletedTs, &p)
	if err == nil {
		if oldHash != hash {
			return nil, ErrJournalRequestMismatch
		}
		result.Purged = p != 0
		result.Replayed = true
		return result, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	if purged > 0 {
		return nil, ErrJournalPurged
	}
	nowSec := time.Now().Unix()
	var e *JournalEntry
	if m.Operation == "create" {
		if m.ExpectedVersion != 0 {
			return nil, ErrJournalState
		}
		var existing int
		if err := tx.QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM journal_entry WHERE uid=?"), m.UID).Scan(&existing); err != nil {
			return nil, err
		}
		if existing > 0 {
			return nil, ErrJournalConflict
		}
		e = &JournalEntry{UID: m.UID, CreatorID: m.CreatorID, EntryDate: m.EntryDate, Title: m.Title, Content: m.Content, AttachmentUIDs: slices.Clone(m.AttachmentUIDs), Version: 1, CreatedTs: nowSec, UpdatedTs: nowSec}
		_, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_entry("+journalEntryColumns+") VALUES(?,?,?,?,?,?,?,?,?)"), e.UID, e.CreatorID, e.EntryDate, e.Title, e.Content, e.Version, e.CreatedTs, e.UpdatedTs, e.DeletedTs)
		if err != nil {
			return nil, err
		}
	} else {
		e, err = s.journalEntry(ctx, tx, m.CreatorID, m.UID)
		if err != nil {
			return nil, err
		}
		if e.Version != m.ExpectedVersion {
			return nil, ErrJournalConflict
		}
		switch m.Operation {
		case "update", "checkpoint", "restore_revision", "trash":
			if e.DeletedTs != 0 {
				return nil, ErrJournalState
			}
		case "restore", "purge":
			if e.DeletedTs == 0 {
				return nil, ErrJournalState
			}
		default:
			return nil, ErrJournalState
		}
		if m.Operation == "trash" || m.Operation == "restore_revision" || (m.Operation == "update" && m.EntryDate != e.EntryDate) {
			if err = s.journalCheckpoint(ctx, tx, e, "before_"+m.Operation, true); err != nil {
				return nil, err
			}
		}
		switch m.Operation {
		case "update":
			e.EntryDate = m.EntryDate
			e.Title = m.Title
			e.Content = m.Content
			e.AttachmentUIDs = slices.Clone(m.AttachmentUIDs)
		case "trash":
			e.DeletedTs = nowSec
		case "restore":
			e.DeletedTs = 0
		case "restore_revision":
			rs, err := s.journalRevisions(ctx, tx, m.CreatorID, m.UID, m.RevisionUID, true)
			if err != nil {
				return nil, err
			}
			if len(rs) == 0 {
				return nil, ErrJournalNotFound
			}
			r := rs[0]
			e.EntryDate = r.EntryDate
			e.Title = r.Title
			e.Content = r.Content
			e.AttachmentUIDs = r.AttachmentUIDs
		default:
			// checkpoint and purge preserve the current content.
		}
		res, err := tx.ExecContext(ctx, s.journalSQL("UPDATE journal_entry SET entry_date=?,title=?,content=?,version=version+1,updated_ts=?,deleted_ts=? WHERE uid=? AND creator_id=? AND version=?"), e.EntryDate, e.Title, e.Content, nowSec, e.DeletedTs, e.UID, e.CreatorID, m.ExpectedVersion)
		if err != nil {
			return nil, err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return nil, err
		}
		if n != 1 {
			return nil, ErrJournalConflict
		}
		e.Version++
		e.UpdatedTs = nowSec
	}
	result = &JournalMutationResult{UID: e.UID, Version: e.Version, DeletedTs: e.DeletedTs, Purged: m.Operation == "purge"}
	if m.Operation == "purge" {
		if _, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_file_cleanup(uid,creator_id,storage_type,reference,payload) SELECT uid,creator_id,storage_type,reference,payload FROM journal_attachment WHERE creator_id=? AND entry_uid=?"), m.CreatorID, m.UID); err != nil {
			return nil, err
		}
		for _, table := range []string{"journal_attachment_ref", "journal_revision"} {
			if _, err = tx.ExecContext(ctx, s.journalSQL("DELETE FROM "+table+" WHERE entry_uid=?"), m.UID); err != nil {
				return nil, err
			}
		}
		if _, err = tx.ExecContext(ctx, s.journalSQL("DELETE FROM journal_attachment WHERE entry_uid=? AND creator_id=?"), m.UID, m.CreatorID); err != nil {
			return nil, err
		}
		if _, err = tx.ExecContext(ctx, s.journalSQL("DELETE FROM journal_entry WHERE uid=? AND creator_id=?"), m.UID, m.CreatorID); err != nil {
			return nil, err
		}
		if _, err = tx.ExecContext(ctx, s.journalSQL("UPDATE journal_mutation SET purged=1 WHERE creator_id=? AND entry_uid=?"), m.CreatorID, m.UID); err != nil {
			return nil, err
		}
	} else {
		slices.Sort(e.AttachmentUIDs)
		if err = s.journalBind(ctx, tx, e); err != nil {
			return nil, err
		}
		if err = s.journalCheckpoint(ctx, tx, e, m.Operation, m.Checkpoint || m.Operation == "create" || m.Operation == "checkpoint" || m.Operation == "restore_revision"); err != nil {
			return nil, err
		}
	}
	p = 0
	if result.Purged {
		p = 1
	}
	_, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_mutation(creator_id,request_id,entry_uid,operation,request_hash,result_version,deleted_ts,purged,created_ts) VALUES(?,?,?,?,?,?,?,?,?)"), m.CreatorID, m.RequestID, m.UID, m.Operation, hash, result.Version, result.DeletedTs, p, nowSec)
	if err != nil {
		return nil, err
	}
	if GetDeleteUserFailpoint(ctx) == DeleteUserFailpointBeforeCommit {
		return nil, errors.New("journal transaction failpoint before commit")
	}
	return result, tx.Commit()
}

func (s *Store) journalUserTable() string {
	if s.profile.Driver == "mysql" {
		return "`user`"
	}
	return `"user"`
}
