package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"embed"
	"fmt"
	"strings"

	"github.com/pkg/errors"
)

//go:embed journal_migration
var journalMigrationFS embed.FS

func journalDialectSQL(driver, query string) string {
	if driver != "postgres" {
		return query
	}
	var out strings.Builder
	n := 1
	for _, c := range query {
		if c == '?' {
			fmt.Fprintf(&out, "$%d", n)
			n++
		} else {
			out.WriteRune(c)
		}
	}
	return out.String()
}

func (s *Store) journalSQL(query string) string { return journalDialectSQL(s.profile.Driver, query) }

func journalTables() []string {
	return []string{"journal_attachment_ref", "journal_revision", "journal_attachment", "journal_mutation", "journal_file_cleanup", "journal_setting", "journal_entry"}
}

// MigrateJournal installs independently versioned diary tables without changing upstream semver.
func (s *Store) MigrateJournal(ctx context.Context) error {
	script, err := journalMigrationFS.ReadFile("journal_migration/" + s.profile.Driver + "/001.sql")
	if err != nil {
		return err
	}
	checksum := fmt.Sprintf("%x", sha256.Sum256(script))
	db := s.driver.GetDB()
	if _, err = db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS journal_schema_migration (version INTEGER PRIMARY KEY, checksum VARCHAR(64) NOT NULL, status VARCHAR(16) NOT NULL, applied_ts BIGINT NOT NULL)`); err != nil {
		return err
	}
	rows, err := db.QueryContext(ctx, "SELECT version, checksum, status FROM journal_schema_migration")
	if err != nil {
		return err
	}
	defer rows.Close()
	found := false
	for rows.Next() {
		var version int
		var sum, state string
		if err = rows.Scan(&version, &sum, &state); err != nil {
			return err
		}
		if version != 1 || sum != checksum || state != "applied" {
			return errors.New("unsupported or incomplete journal migration; restore or explicitly repair before startup")
		}
		found = true
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if found {
		for _, table := range journalTables() {
			exists, err := s.journalTableExists(ctx, table)
			if err != nil {
				return err
			}
			if !exists {
				return errors.Errorf("journal table %s missing despite applied migration", table)
			}
		}
		return nil
	}
	// Missing ledger is safe only when no module table exists: never bless partial/manual schemas.
	var count int
	query := "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'journal_%' AND name <> 'journal_schema_migration'"
	if s.profile.Driver == "mysql" {
		query = "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'journal_%' AND table_name <> 'journal_schema_migration'"
	}
	if s.profile.Driver == "postgres" {
		query = "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=current_schema() AND table_name LIKE 'journal_%' AND table_name <> 'journal_schema_migration'"
	}
	if err = db.QueryRowContext(ctx, query).Scan(&count); err != nil {
		return err
	}
	if count != 0 {
		return errors.New("journal tables exist without migration ledger")
	}
	if s.profile.Driver == "mysql" {
		if _, err = db.ExecContext(ctx, s.journalSQL("INSERT INTO journal_schema_migration(version,checksum,status,applied_ts) VALUES(1,?,'applying',0)"), checksum); err != nil {
			return err
		}
		for stmt := range strings.SplitSeq(string(script), ";") {
			if strings.TrimSpace(stmt) == "" {
				continue
			}
			if _, err = db.ExecContext(ctx, stmt); err != nil {
				_, _ = db.ExecContext(ctx, "UPDATE journal_schema_migration SET status='failed' WHERE version=1")
				return errors.Wrap(err, "journal MySQL migration failed; restore before restart")
			}
		}
		_, err = db.ExecContext(ctx, "UPDATE journal_schema_migration SET status='applied',applied_ts=UNIX_TIMESTAMP() WHERE version=1")
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for stmt := range strings.SplitSeq(string(script), ";") {
		if strings.TrimSpace(stmt) == "" {
			continue
		}
		if _, err = tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, s.journalSQL("INSERT INTO journal_schema_migration(version,checksum,status,applied_ts) VALUES(1,?,'applied',0)"), checksum)
	if err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteJournalUserTx removes all owner data and durably queues its exact files in the caller's user deletion transaction.
func DeleteJournalUserTx(ctx context.Context, tx *sql.Tx, driver string, owner int32) error {
	q := func(s string) string { return journalDialectSQL(driver, s) }
	if _, err := tx.ExecContext(ctx, q("INSERT INTO journal_file_cleanup(uid,creator_id,storage_type,reference,payload) SELECT uid,creator_id,storage_type,reference,payload FROM journal_attachment WHERE creator_id=?"), owner); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, q("DELETE FROM journal_attachment_ref WHERE entry_uid IN (SELECT uid FROM journal_entry WHERE creator_id=?)"), owner); err != nil {
		return err
	}
	for _, table := range []string{"journal_revision", "journal_attachment", "journal_entry", "journal_mutation", "journal_setting"} {
		if _, err := tx.ExecContext(ctx, q("DELETE FROM "+table+" WHERE creator_id=?"), owner); err != nil {
			return err
		}
	}
	return nil
}

// RecoverEmptyJournalMigration explicitly restarts an interrupted initial module migration.
// It refuses unknown checksums, any data, or a completed ledger. Stop all instances first.
// MySQL DDL is not transactional; each repeat rechecks the remaining tables before dropping them.
func (s *Store) RecoverEmptyJournalMigration(ctx context.Context) error {
	script, err := journalMigrationFS.ReadFile("journal_migration/" + s.profile.Driver + "/001.sql")
	if err != nil {
		return err
	}
	expected := fmt.Sprintf("%x", sha256.Sum256(script))
	var checksum, state string
	var version int
	if err = s.driver.GetDB().QueryRowContext(ctx, "SELECT version,checksum,status FROM journal_schema_migration").Scan(&version, &checksum, &state); err != nil {
		return err
	}
	if version != 1 || checksum != expected || (state != "failed" && state != "applying") {
		return errors.New("journal migration is not a recognized interrupted initialization")
	}
	var ledgerCount int
	if err = s.driver.GetDB().QueryRowContext(ctx, "SELECT COUNT(*) FROM journal_schema_migration").Scan(&ledgerCount); err != nil {
		return err
	}
	if ledgerCount != 1 {
		return errors.New("unknown journal migration ledger")
	}
	tables := journalTables()
	existing := []string{}
	for _, table := range tables {
		exists, err := s.journalTableExists(ctx, table)
		if err != nil {
			return err
		}
		if !exists {
			continue
		}
		var count int
		if err = s.driver.GetDB().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return errors.New("journal recovery refuses a nonempty module table")
		}
		existing = append(existing, table)
	}
	for _, table := range existing {
		if _, err = s.driver.GetDB().ExecContext(ctx, "DROP TABLE "+table); err != nil {
			return err
		}
	}
	if _, err = s.driver.GetDB().ExecContext(ctx, "DELETE FROM journal_schema_migration"); err != nil {
		return err
	}
	return s.MigrateJournal(ctx)
}

func (s *Store) journalTableExists(ctx context.Context, table string) (bool, error) {
	query := "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?"
	if s.profile.Driver == "mysql" {
		query = "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?"
	}
	if s.profile.Driver == "postgres" {
		query = "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=?"
	}
	var count int
	err := s.driver.GetDB().QueryRowContext(ctx, s.journalSQL(query), table).Scan(&count)
	return count > 0, err
}
