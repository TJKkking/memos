package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"uuid"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	apipb "github.com/usememos/memos/proto/gen/api"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

func journalTestOwner(t *testing.T, s *APIService) (context.Context, string) {
	t.Helper()
	u, err := s.Store.CreateUser(context.Background(), &store.User{Username: "j" + strings.ReplaceAll(uuid.NewV4().String(), "-", "")[:12], Role: store.RoleUser})
	require.NoError(t, err)
	return auth.SetUserClaimsInContext(context.Background(), &auth.UserClaims{UserID: u.ID}), strconv.Itoa(int(u.ID))
}

func TestJournalPrivateMutationAndHistory(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	other, _ := journalTestOwner(t, s)
	uid := uuid.NewV4().String()
	r := &apipb.CreateJournalEntryRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), EntryDate: "2026-09-07", Content: "私密正文", Title: "标题"}
	_, err := s.CreateJournalEntry(context.Background(), r)
	require.Equal(t, codes.Unauthenticated, status.Code(err))
	_, err = s.CreateJournalEntry(other, r)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	pat := auth.SetUserInContext(context.Background(), &store.User{ID: auth.GetUserClaims(ctx).UserID}, "memos_pat_secret")
	_, err = s.CreateJournalEntry(pat, r)
	require.Equal(t, codes.Unauthenticated, status.Code(err))
	created, err := s.CreateJournalEntry(ctx, r)
	require.NoError(t, err)
	require.EqualValues(t, 1, created.Version)
	updated, err := s.UpdateJournalEntry(ctx, &apipb.UpdateJournalEntryRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), ExpectedVersion: 1, EntryDate: r.EntryDate, Content: "第二版", Checkpoint: true})
	require.NoError(t, err)
	require.EqualValues(t, 2, updated.Version)
	replay, err := s.CreateJournalEntry(ctx, r)
	require.NoError(t, err)
	require.EqualValues(t, 1, replay.Version)
	_, err = s.UpdateJournalEntry(ctx, &apipb.UpdateJournalEntryRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), ExpectedVersion: 1, EntryDate: r.EntryDate, Content: "过期"})
	require.Equal(t, codes.Aborted, status.Code(err))
	_, err = s.GetJournalEntry(other, &apipb.GetJournalEntryRequest{Uid: uid})
	require.Equal(t, codes.NotFound, status.Code(err))
	list, err := s.SearchJournalEntries(ctx, &apipb.SearchJournalEntriesRequest{Query: "第二"})
	require.NoError(t, err)
	require.Len(t, list.Entries, 1)
	encoded, err := json.Marshal(list)
	require.NoError(t, err)
	require.NotContains(t, string(encoded), "第二版")
	revisions, err := s.ListJournalRevisions(ctx, &apipb.ListJournalRevisionsRequest{Uid: uid})
	require.NoError(t, err)
	require.NotEmpty(t, revisions.Revisions)
	for _, r := range revisions.Revisions {
		require.Empty(t, r.Content)
	}
	trash, err := s.TrashJournalEntry(ctx, &apipb.JournalActionRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), ExpectedVersion: 2})
	require.NoError(t, err)
	purge := &apipb.JournalActionRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), ExpectedVersion: trash.Version}
	purged, err := s.PurgeJournalEntry(ctx, purge)
	require.NoError(t, err)
	require.True(t, purged.Purged)
	_, err = s.CreateJournalEntry(ctx, r)
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
}

func TestJournalValidation(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	for _, date := range []string{"2026-02-30", "2026-9-07", "2026-09-07T00:00:00Z"} {
		_, err := s.CreateJournalEntry(ctx, &apipb.CreateJournalEntryRequest{Uid: uuid.NewV4().String(), ExpectedOwner: owner, RequestId: uuid.NewV4().String(), EntryDate: date, Content: "x"})
		require.Equal(t, codes.InvalidArgument, status.Code(err))
	}
	m := &store.JournalMutation{EntryDate: "2026-09-07", Content: "![x](journal-attachment:" + uuid.NewV4().String() + ")"}
	require.Error(t, validateJournalContent(m))
	m.Content = "![uploading](journal-pending:" + uuid.NewV4().String() + ")"
	require.Equal(t, codes.InvalidArgument, status.Code(validateJournalContent(m)))
	_, err := s.UpdateJournalSettings(ctx, &apipb.UpdateJournalSettingsRequest{ExpectedOwner: owner, TimeZone: "Local"})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
	_, err = s.ListJournalDates(ctx, &apipb.ListJournalDatesRequest{StartDate: "2025-01-01", EndDate: "2026-09-07"})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestJournalZIPAndExactFiles(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	ownerID := auth.GetUserClaims(ctx).UserID
	uid := uuid.NewV4().String()
	imageUID := uuid.NewV4().String()
	blob := []byte("synthetic image bytes")
	a := &store.JournalAttachment{UID: imageUID, CreatorID: ownerID, EntryUID: uid, Type: "image/png", Size: int64(len(blob)), StorageType: "LOCAL", Reference: "journal/" + owner + "/" + imageUID + ".png"}
	require.NoError(t, s.writeJournalImage(ctx, a, blob))
	e := &store.JournalEntry{UID: uid, EntryDate: "2026-09-07", Content: "![image](journal-attachment:" + imageUID + ")", Version: 1, AttachmentUIDs: []string{imageUID}}
	var output bytes.Buffer
	require.NoError(t, s.writeJournalZIP(ctx, &output, &store.JournalExportSnapshot{Entries: []*store.JournalEntry{e}, Attachments: []*store.JournalAttachment{a}}, journalExportRequest{}))
	archive, err := zip.NewReader(bytes.NewReader(output.Bytes()), int64(output.Len()))
	require.NoError(t, err)
	files := map[string]string{}
	for _, file := range archive.File {
		reader, err := file.Open()
		require.NoError(t, err)
		body, err := io.ReadAll(reader)
		require.NoError(t, err)
		require.NoError(t, reader.Close())
		files[file.Name] = string(body)
	}
	require.Contains(t, files["journal-export/entries/2026-09-07/"+uid+".md"], "../../attachments/"+imageUID+".png")
	require.Contains(t, files["journal-export/manifest.json"], "sha256")
	sentinel := filepath.Join(s.Profile.Data, "keep.png")
	require.NoError(t, os.WriteFile(sentinel, []byte("keep"), 0600))
	bad := *a
	bad.Reference = "../keep.png"
	require.Error(t, s.removeJournalImage(ctx, &bad))
	require.FileExists(t, sentinel)
	require.NoError(t, s.removeJournalImage(ctx, a))
	require.NoError(t, s.removeJournalImage(ctx, a))
	output.Reset()
	require.Error(t, s.writeJournalZIP(ctx, &output, &store.JournalExportSnapshot{Entries: []*store.JournalEntry{e}, Attachments: []*store.JournalAttachment{a}}, journalExportRequest{}))
}

func (s *APIService) writeJournalZIP(ctx context.Context, w io.Writer, snapshot *store.JournalExportSnapshot, request journalExportRequest) error {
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
