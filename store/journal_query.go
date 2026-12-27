package store

import (
	"context"
	"database/sql"
	"strings"
)

type journalQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

const journalEntryColumns = "uid,creator_id,entry_date,title,content,version,created_ts,updated_ts,deleted_ts"

func scanJournalEntry(row interface{ Scan(...any) error }) (*JournalEntry, error) {
	e := &JournalEntry{}
	err := row.Scan(&e.UID, &e.CreatorID, &e.EntryDate, &e.Title, &e.Content, &e.Version, &e.CreatedTs, &e.UpdatedTs, &e.DeletedTs)
	if err == sql.ErrNoRows {
		return nil, ErrJournalNotFound
	}
	return e, err
}

func (s *Store) journalRefs(ctx context.Context, q journalQuerier, uid, rid string) ([]string, error) {
	rows, err := q.QueryContext(ctx, s.journalSQL("SELECT attachment_uid FROM journal_attachment_ref WHERE entry_uid=? AND revision_uid=? ORDER BY attachment_uid"), uid, rid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) journalEntry(ctx context.Context, q journalQuerier, owner int32, uid string) (*JournalEntry, error) {
	e, err := scanJournalEntry(q.QueryRowContext(ctx, s.journalSQL("SELECT "+journalEntryColumns+" FROM journal_entry WHERE creator_id=? AND uid=?"), owner, uid))
	if err != nil {
		return nil, err
	}
	e.AttachmentUIDs, err = s.journalRefs(ctx, q, uid, "")
	return e, err
}

// GetJournalEntry retrieves private current content including trashed content.
func (s *Store) GetJournalEntry(ctx context.Context, owner int32, uid string) (*JournalEntry, error) {
	return s.journalEntry(ctx, s.driver.GetDB(), owner, uid)
}

func (s *Store) journalEntries(ctx context.Context, q journalQuerier, f *FindJournalEntries, full bool) ([]*JournalEntry, error) {
	cols := journalEntryColumns
	if !full {
		cols = "uid,creator_id,entry_date,title,'' AS content,version,created_ts,updated_ts,deleted_ts"
	}
	query := "SELECT " + cols + " FROM journal_entry WHERE creator_id=?"
	args := []any{f.CreatorID}
	if !f.IncludeDeleted {
		if f.Deleted {
			query += " AND deleted_ts>0"
		} else {
			query += " AND deleted_ts=0"
		}
	}
	if f.StartDate != "" {
		query += " AND entry_date>=?"
		args = append(args, f.StartDate)
	}
	if f.EndDate != "" {
		query += " AND entry_date<=?"
		args = append(args, f.EndDate)
	}
	if f.Search != "" {
		query += " AND (title LIKE ? ESCAPE '!' OR content LIKE ? ESCAPE '!')"
		term := "%" + strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(f.Search) + "%"
		args = append(args, term, term)
	}
	query += " ORDER BY entry_date DESC,created_ts DESC,uid DESC"
	if f.Limit > 0 {
		query += " LIMIT ? OFFSET ?"
		args = append(args, f.Limit, f.Offset)
	}
	rows, err := q.QueryContext(ctx, s.journalSQL(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []*JournalEntry{}
	for rows.Next() {
		e, err := scanJournalEntry(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, e)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	for _, e := range result {
		e.AttachmentUIDs, err = s.journalRefs(ctx, q, e.UID, "")
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}

// ListJournalEntries returns metadata without diary plaintext.
func (s *Store) ListJournalEntries(ctx context.Context, f *FindJournalEntries) ([]*JournalEntry, error) {
	return s.journalEntries(ctx, s.driver.GetDB(), f, false)
}

func (s *Store) journalRevisions(ctx context.Context, q journalQuerier, owner int32, uid, rid string, full bool) ([]*JournalRevision, error) {
	content := "''"
	if full {
		content = "content"
	}
	query := "SELECT revision_uid,entry_uid,creator_id,source_version,entry_date,title," + content + ",reason,created_ts FROM journal_revision WHERE creator_id=? AND entry_uid=?"
	args := []any{owner, uid}
	if rid != "" {
		query += " AND revision_uid=?"
		args = append(args, rid)
	}
	query += " ORDER BY source_version DESC,revision_uid DESC"
	rows, err := q.QueryContext(ctx, s.journalSQL(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*JournalRevision{}
	for rows.Next() {
		r := &JournalRevision{}
		if err = rows.Scan(&r.RevisionUID, &r.UID, &r.CreatorID, &r.SourceVersion, &r.EntryDate, &r.Title, &r.Content, &r.Reason, &r.CreatedTs); err != nil {
			return nil, err
		}
		r.Version = r.SourceVersion
		out = append(out, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	for _, r := range out {
		r.AttachmentUIDs, err = s.journalRefs(ctx, q, uid, r.RevisionUID)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ListJournalRevisions returns checkpoint metadata.
func (s *Store) ListJournalRevisions(ctx context.Context, owner int32, uid string) ([]*JournalRevision, error) {
	if _, err := s.GetJournalEntry(ctx, owner, uid); err != nil {
		return nil, err
	}
	return s.journalRevisions(ctx, s.driver.GetDB(), owner, uid, "", false)
}

// GetJournalRevision returns one owner-scoped checkpoint.
func (s *Store) GetJournalRevision(ctx context.Context, owner int32, uid, rid string) (*JournalRevision, error) {
	rs, err := s.journalRevisions(ctx, s.driver.GetDB(), owner, uid, rid, true)
	if err != nil {
		return nil, err
	}
	if len(rs) == 0 {
		return nil, ErrJournalNotFound
	}
	return rs[0], nil
}

// GetJournalSetting returns the saved IANA timezone, or empty before initialization.
func (s *Store) GetJournalSetting(ctx context.Context, owner int32) (string, error) {
	var tz string
	err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT timezone FROM journal_setting WHERE creator_id=?"), owner).Scan(&tz)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return tz, err
}

// SetJournalSetting saves a journal-only timezone.
func (s *Store) SetJournalSetting(ctx context.Context, owner int32, tz string) error {
	l := s.journalLock(owner)
	l.mutation.Lock()
	defer l.mutation.Unlock()
	var exists int
	if err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL("SELECT COUNT(*) FROM "+s.journalUserTable()+" WHERE id=?"), owner).Scan(&exists); err != nil {
		return err
	}
	if exists != 1 {
		return ErrJournalNotFound
	}
	q := "INSERT INTO journal_setting(creator_id,timezone) VALUES(?,?) ON CONFLICT(creator_id) DO UPDATE SET timezone=excluded.timezone"
	if s.profile.Driver == "mysql" {
		q = "INSERT INTO journal_setting(creator_id,timezone) VALUES(?,?) ON DUPLICATE KEY UPDATE timezone=VALUES(timezone)"
	}
	_, err := s.driver.GetDB().ExecContext(ctx, s.journalSQL(q), owner, tz)
	return err
}

// ExportJournalSnapshot reads entries, revisions and images in one consistent transaction.
// Callers hold LockJournalExport until the file stream finishes.
func (s *Store) ExportJournalSnapshot(ctx context.Context, f *FindJournalEntries, history bool) (*JournalExportSnapshot, error) {
	tx, err := s.driver.GetDB().BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := &JournalExportSnapshot{}
	out.Entries, err = s.journalEntries(ctx, tx, f, true)
	if err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	for _, e := range out.Entries {
		for _, id := range e.AttachmentUIDs {
			ids[id] = true
		}
		if history {
			rs, err := s.journalRevisions(ctx, tx, f.CreatorID, e.UID, "", true)
			if err != nil {
				return nil, err
			}
			out.Revisions = append(out.Revisions, rs...)
			for _, r := range rs {
				for _, id := range r.AttachmentUIDs {
					ids[id] = true
				}
			}
		}
	}
	for id := range ids {
		a, err := s.journalAttachment(ctx, tx, f.CreatorID, id)
		if err != nil {
			return nil, err
		}
		out.Attachments = append(out.Attachments, a)
	}
	return out, tx.Commit()
}

// StreamJournalSnapshot emits a consistent export one body at a time into caller-owned temporary files.
// Callbacks must not write to the database. Keep LockJournalExport until subsequent image streaming finishes.
func (s *Store) StreamJournalSnapshot(ctx context.Context, f *FindJournalEntries, history bool, onEntry func(*JournalEntry) error, onRevision func(*JournalRevision) error, onAttachment func(*JournalAttachment) error) error {
	tx, err := s.driver.GetDB().BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable, ReadOnly: true})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Metadata rows are small and close before subsequent queries (including SQLite's single-connection configurations).
	entries, err := s.journalEntries(ctx, tx, f, false)
	if err != nil {
		return err
	}
	images := map[string]bool{}
	for _, meta := range entries {
		if err = ctx.Err(); err != nil {
			return err
		}
		entry, err := s.journalEntry(ctx, tx, f.CreatorID, meta.UID)
		if err != nil {
			return err
		}
		if onEntry != nil {
			if err = onEntry(entry); err != nil {
				return err
			}
		}
		for _, id := range entry.AttachmentUIDs {
			images[id] = true
		}
		if !history {
			continue
		}
		revisions, err := s.journalRevisions(ctx, tx, f.CreatorID, meta.UID, "", false)
		if err != nil {
			return err
		}
		for _, metaRevision := range revisions {
			rs, err := s.journalRevisions(ctx, tx, f.CreatorID, meta.UID, metaRevision.RevisionUID, true)
			if err != nil {
				return err
			}
			if len(rs) != 1 {
				return ErrJournalNotFound
			}
			revision := rs[0]
			if onRevision != nil {
				if err = onRevision(revision); err != nil {
					return err
				}
			}
			for _, id := range revision.AttachmentUIDs {
				images[id] = true
			}
		}
	}
	for id := range images {
		attachment, err := s.journalAttachment(ctx, tx, f.CreatorID, id)
		if err != nil {
			return err
		}
		if onAttachment != nil {
			if err = onAttachment(attachment); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
