package v1

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
	"time"

	"github.com/pkg/errors"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/usememos/memos/store"
)

type journalExportRequest struct {
	StartDate      string `json:"start_date"`
	EndDate        string `json:"end_date"`
	IncludeHistory bool   `json:"include_history"`
	IncludeTrash   bool   `json:"include_trash"`
}
type journalExportManifest struct {
	FormatVersion int                  `json:"formatVersion"`
	Scope         journalExportRequest `json:"scope"`
	Entries       []journalExportEntry `json:"entries"`
	Files         map[string]string    `json:"sha256"`
	Images        map[string]string    `json:"images"`
}
type journalExportEntry struct {
	UID     string `json:"uid"`
	Version int64  `json:"version"`
	Path    string `json:"path"`
	Trashed bool   `json:"trashed"`
}

func (s *APIV1Service) exportJournal(w http.ResponseWriter, r *http.Request) {
	var request journalExportRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 8192))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid export request"))
		return
	}
	for _, date := range []string{request.StartDate, request.EndDate} {
		if date != "" {
			if err := validateJournalDate(date); err != nil {
				journalHTTPError(w, err)
				return
			}
		}
	}
	if request.StartDate != "" && request.EndDate != "" && request.StartDate > request.EndDate {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid date range"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	owner, _ := requireJournalOwner(ctx, "", false)
	release, err := s.Store.LockJournalExportContext(ctx, owner)
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	snapshotFile, err := os.CreateTemp("", "memos-journal-snapshot-*.json")
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	defer os.Remove(snapshotFile.Name())
	defer snapshotFile.Close()
	encoder := json.NewEncoder(snapshotFile)
	images := []*store.JournalAttachment{}
	err = s.Store.StreamJournalSnapshot(ctx, &store.FindJournalEntries{CreatorID: owner, StartDate: request.StartDate, EndDate: request.EndDate, IncludeDeleted: request.IncludeTrash}, request.IncludeHistory,
		func(e *store.JournalEntry) error { return encoder.Encode(journalExportRecord{Entry: e}) },
		func(r *store.JournalRevision) error { return encoder.Encode(journalExportRecord{Revision: r}) },
		func(a *store.JournalAttachment) error { images = append(images, a); return nil })
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	iterate := func(visit func(*store.JournalEntry, *store.JournalRevision) error) error {
		if _, err := snapshotFile.Seek(0, io.SeekStart); err != nil {
			return err
		}
		decoder := json.NewDecoder(snapshotFile)
		for {
			var record journalExportRecord
			if err := decoder.Decode(&record); err == io.EOF {
				return nil
			} else if err != nil {
				return err
			}
			if err := visit(record.Entry, record.Revision); err != nil {
				return err
			}
		}
	}
	// Build the complete archive on a private temporary file before HTTP success.
	// This bounds image memory and ensures a missing object cannot look like a complete export.
	file, err := os.CreateTemp("", "memos-journal-export-*.zip")
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err = s.writeJournalZIPStream(ctx, file, images, iterate, request); err != nil {
		journalHTTPError(w, status.Error(codes.Internal, "journal export incomplete; no archive returned"))
		return
	}
	// The complete ZIP now owns every exported byte. Client network speed must
	// no longer prevent permanent deletion of the original journal objects.
	release()
	release = nil
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	stat, err := file.Stat()
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="journal-export.zip"`)
	w.Header().Set("Content-Length", fmt.Sprint(stat.Size()))
	stopDeadline := journalExportWriteDeadline(ctx, w)
	defer stopDeadline()
	_, _ = io.Copy(w, &journalContextReader{ctx: ctx, reader: file})
}

func journalExportWriteDeadline(ctx context.Context, w http.ResponseWriter) func() {
	controller := http.NewResponseController(w)
	if deadline, ok := ctx.Deadline(); ok {
		_ = controller.SetWriteDeadline(deadline)
	}
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		// A canceled context alone cannot interrupt a blocked socket Write.
		_ = controller.SetWriteDeadline(time.Now())
		close(done)
	})
	return func() {
		if !stop() {
			<-done
		}
		if ctx.Err() == nil {
			_ = controller.SetWriteDeadline(time.Time{})
		}
	}
}

type journalContextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r *journalContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}

type journalExportRecord struct {
	Entry    *store.JournalEntry    `json:"entry,omitempty"`
	Revision *store.JournalRevision `json:"revision,omitempty"`
}

func (s *APIV1Service) writeJournalZIP(ctx context.Context, w io.Writer, snapshot *store.JournalExportSnapshot, request journalExportRequest) error {
	return s.writeJournalZIPStream(ctx, w, snapshot.Attachments, func(visit func(*store.JournalEntry, *store.JournalRevision) error) error {
		for _, e := range snapshot.Entries {
			if err := visit(e, nil); err != nil {
				return err
			}
		}
		for _, r := range snapshot.Revisions {
			if err := visit(nil, r); err != nil {
				return err
			}
		}
		return nil
	}, request)
}
func (s *APIV1Service) writeJournalZIPStream(ctx context.Context, w io.Writer, images []*store.JournalAttachment, iterate func(func(*store.JournalEntry, *store.JournalRevision) error) error, request journalExportRequest) error {
	archive := zip.NewWriter(w)
	manifest := journalExportManifest{FormatVersion: 1, Scope: request, Entries: []journalExportEntry{}, Files: map[string]string{}, Images: map[string]string{}}
	write := func(name string, reader io.Reader) (int64, error) {
		entry, err := archive.Create("journal-export/" + name)
		if err != nil {
			return 0, err
		}
		hash := sha256.New()
		n, err := io.Copy(io.MultiWriter(entry, hash), &journalContextReader{ctx: ctx, reader: reader})
		if err != nil {
			return n, err
		}
		manifest.Files[name] = hex.EncodeToString(hash.Sum(nil))
		return n, nil
	}
	for _, a := range images {
		if a == nil {
			return errors.New("missing journal image")
		}
		name := "attachments/" + a.UID + journalImageMIMEs[a.Type]
		reader, err := s.openJournalImage(ctx, a)
		if err != nil {
			return err
		}
		n, err := write(name, io.LimitReader(reader, a.Size+1))
		_ = reader.Close()
		if err != nil {
			return err
		}
		if n != a.Size {
			return errors.New("journal image size mismatch")
		}
		manifest.Images[a.UID] = name
	}
	markdown := func(e *store.JournalEntry, name string) error {
		content := e.Content
		for _, uid := range e.AttachmentUIDs {
			imageName, ok := manifest.Images[uid]
			if !ok {
				return errors.New("missing journal image mapping")
			}
			depth := strings.Count(path.Dir(name), "/") + 1
			content = strings.ReplaceAll(content, "journal-attachment:"+uid, strings.Repeat("../", depth)+imageName)
		}
		body := fmt.Sprintf("Date: %s\nTitle: %s\nCreated: %s\nUpdated: %s\nUID: %s\nVersion: %d\n\n%s\n", e.EntryDate, strings.ReplaceAll(e.Title, "\n", " "), time.Unix(e.CreatedTs, 0).UTC().Format(time.RFC3339), time.Unix(e.UpdatedTs, 0).UTC().Format(time.RFC3339), e.UID, e.Version, content)
		_, err := write(name, strings.NewReader(body))
		return err
	}
	if err := iterate(func(e *store.JournalEntry, r *store.JournalRevision) error {
		if e != nil {
			name := "entries/" + e.EntryDate + "/" + e.UID + ".md"
			if err := markdown(e, name); err != nil {
				return err
			}
			manifest.Entries = append(manifest.Entries, journalExportEntry{UID: e.UID, Version: e.Version, Path: name, Trashed: e.DeletedTs > 0})
		}
		if r != nil {
			name := "history/" + r.UID + "/" + r.RevisionUID + ".md"
			if err := markdown(&r.JournalEntry, name); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	entry, err := archive.Create("journal-export/manifest.json")
	if err != nil {
		return err
	}
	if err = json.NewEncoder(entry).Encode(manifest); err != nil {
		return err
	}
	return archive.Close()
}
