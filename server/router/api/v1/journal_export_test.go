package v1

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	v1pb "github.com/usememos/memos/proto/gen/api/v1"
)

type journalBlockedResponse struct {
	net.Conn
	header  http.Header
	started chan struct{}
	once    sync.Once
}

func (w *journalBlockedResponse) Header() http.Header { return w.header }
func (*journalBlockedResponse) WriteHeader(int)       {}
func (w *journalBlockedResponse) Write(p []byte) (int, error) {
	w.once.Do(func() { close(w.started) })
	return w.Conn.Write(p)
}

func TestJournalExportSlowClientReleasesLifecycleAndCancels(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	uid := uuid.NewString()
	_, err := s.CreateJournalEntry(ctx, &v1pb.CreateJournalEntryRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewString(), EntryDate: "2026-09-07", Content: "export cancellation"})
	require.NoError(t, err)
	trashed, err := s.TrashJournalEntry(ctx, &v1pb.JournalActionRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewString(), ExpectedVersion: 1})
	require.NoError(t, err)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	writer, reader := net.Pipe()
	defer writer.Close()
	defer reader.Close()
	w := &journalBlockedResponse{Conn: writer, header: make(http.Header), started: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.exportJournal(w, httptest.NewRequest(http.MethodPost, "/api/v1/journal:export", strings.NewReader(`{"include_trash":true}`)).WithContext(ctx))
	}()
	select {
	case <-w.started:
	case <-time.After(3 * time.Second):
		t.Fatal("export did not reach the blocked client")
	}
	// The client has not read a single ZIP byte. Purging originals must already
	// be possible, because the completed temporary ZIP owns the exported data.
	purged := make(chan error, 1)
	go func() {
		_, err := s.PurgeJournalEntry(ctx, &v1pb.JournalActionRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewString(), ExpectedVersion: trashed.Version})
		purged <- err
	}()
	select {
	case err := <-purged:
		require.NoError(t, err)
	case <-time.After(time.Second):
		t.Fatal("slow export client still holds the lifecycle lock")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancellation did not interrupt the blocked response write")
	}
}

func TestJournalExportWriteDeadlineInterruptsSocket(t *testing.T) {
	writer, reader := net.Pipe()
	defer writer.Close()
	defer reader.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	w := &journalBlockedResponse{Conn: writer, header: make(http.Header), started: make(chan struct{})}
	stop := journalExportWriteDeadline(ctx, w)
	defer stop()
	done := make(chan error, 1)
	go func() {
		_, err := w.Write([]byte("zip bytes"))
		done <- err
	}()
	select {
	case err := <-done:
		require.Error(t, err)
	case <-time.After(time.Second):
		t.Fatal("deadline did not interrupt the socket write")
	}
}

func TestJournalEmptyExportUsesArray(t *testing.T) {
	s := newIntegrationService(t)
	ctx, _ := journalTestOwner(t, s)
	response := httptest.NewRecorder()
	s.exportJournal(response, httptest.NewRequest(http.MethodPost, "/api/v1/journal:export", strings.NewReader(`{}`)).WithContext(ctx))
	require.Equal(t, http.StatusOK, response.Code)
	archive, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len()))
	require.NoError(t, err)
	require.Len(t, archive.File, 1)
	require.Equal(t, "journal-export/manifest.json", archive.File[0].Name)
	file, err := archive.File[0].Open()
	require.NoError(t, err)
	defer file.Close()
	var manifest map[string]any
	require.NoError(t, json.NewDecoder(file).Decode(&manifest))
	entries, ok := manifest["entries"].([]any)
	require.True(t, ok, "empty exports use an array compatible with the browser validator")
	require.Empty(t, entries)
}
