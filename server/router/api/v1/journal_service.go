package v1

import (
	"cmp"
	"context"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/pkg/errors"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1pb "github.com/usememos/memos/proto/gen/api/v1"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

const journalMaxContent = 1 << 20

var journalImageReference = regexp.MustCompile(`journal-attachment:([a-fA-F0-9-]{36})`)

func requireJournalOwner(ctx context.Context, expected string, write bool) (int32, error) {
	claims := auth.GetUserClaims(ctx)
	if claims == nil || claims.UserID <= 0 {
		return 0, status.Error(codes.Unauthenticated, "journal requires a browser session")
	}
	if write && expected != strconv.FormatInt(int64(claims.UserID), 10) {
		return 0, status.Error(codes.PermissionDenied, "JOURNAL_OWNER_CHANGED")
	}
	return claims.UserID, nil
}
func journalError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, store.ErrJournalNotFound):
		return status.Error(codes.NotFound, "journal resource not found")
	case errors.Is(err, store.ErrJournalConflict):
		return status.Error(codes.Aborted, "JOURNAL_VERSION_CONFLICT")
	case errors.Is(err, store.ErrJournalPurged):
		return status.Error(codes.FailedPrecondition, "ENTRY_PURGED")
	case errors.Is(err, store.ErrJournalRequestMismatch):
		return status.Error(codes.InvalidArgument, "REQUEST_ID_REUSED")
	case errors.Is(err, store.ErrJournalState):
		return status.Error(codes.FailedPrecondition, "invalid journal state")
	default:
		return status.Error(codes.Internal, "journal operation failed")
	}
}
func validJournalUID(value string) bool {
	u, err := uuid.Parse(value)
	return err == nil && u.String() == value
}
func validateJournalDate(value string) error {
	t, err := time.Parse("2006-01-02", value)
	if err != nil || t.Format("2006-01-02") != value {
		return status.Error(codes.InvalidArgument, "invalid journal date")
	}
	return nil
}
func journalPagination(size int32, token string) (int, int, error) {
	if size < 0 || size > 100 {
		return 0, 0, status.Error(codes.InvalidArgument, "page_size must be between 1 and 100")
	}
	if size == 0 {
		size = 30
	}
	offset := 0
	if token != "" {
		v, err := strconv.Atoi(token)
		if err != nil || v < 0 || v > 10000000 {
			return 0, 0, status.Error(codes.InvalidArgument, "invalid page token")
		}
		offset = v
	}
	return int(size), offset, nil
}
func journalSummary(e *store.JournalEntry) *v1pb.JournalEntrySummary {
	m := &v1pb.JournalEntrySummary{Uid: e.UID, EntryDate: e.EntryDate, Title: e.Title, Version: e.Version, CreateTime: timestamppb.New(time.Unix(e.CreatedTs, 0)), UpdateTime: timestamppb.New(time.Unix(e.UpdatedTs, 0)), ImageCount: int32(len(e.AttachmentUIDs))}
	if e.DeletedTs > 0 {
		m.DeleteTime = timestamppb.New(time.Unix(e.DeletedTs, 0))
	}
	return m
}
func journalRevision(r *store.JournalRevision, body bool) *v1pb.JournalRevision {
	result := &v1pb.JournalRevision{Uid: r.RevisionUID, EntryUid: r.UID, SourceVersion: r.SourceVersion, EntryDate: r.EntryDate, Title: r.Title, Reason: r.Reason, CreateTime: timestamppb.New(time.Unix(r.CreatedTs, 0))}
	if body {
		result.Content = r.Content
		result.AttachmentUids = r.AttachmentUIDs
	}
	return result
}
func validateJournalContent(m *store.JournalMutation) error {
	if err := validateJournalDate(m.EntryDate); err != nil {
		return err
	}
	if !utf8.ValidString(m.Content) || !utf8.ValidString(m.Title) || len(m.Content) > journalMaxContent || utf8.RuneCountInString(m.Title) > 120 {
		return status.Error(codes.InvalidArgument, "journal content or title exceeds limit")
	}
	if strings.Contains(m.Content, "journal-pending:") {
		return status.Error(codes.InvalidArgument, "image upload is not complete")
	}
	if strings.TrimSpace(m.Content) == "" && len(m.AttachmentUIDs) == 0 {
		return status.Error(codes.InvalidArgument, "journal content is empty")
	}
	if len(m.AttachmentUIDs) > 50 {
		return status.Error(codes.InvalidArgument, "maximum 50 images per entry")
	}
	refs := map[string]bool{}
	for _, ref := range journalImageReference.FindAllStringSubmatch(m.Content, -1) {
		refs[ref[1]] = true
	}
	seen := map[string]bool{}
	for _, id := range m.AttachmentUIDs {
		if !validJournalUID(id) || seen[id] || !refs[id] {
			return status.Error(codes.InvalidArgument, "invalid journal attachment references")
		}
		seen[id] = true
	}
	if len(refs) != len(seen) {
		return status.Error(codes.InvalidArgument, "attachment references do not match content")
	}
	return nil
}
func (s *APIV1Service) GetJournalSettings(ctx context.Context, _ *v1pb.GetJournalSettingsRequest) (*v1pb.JournalSettings, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	zone, err := s.Store.GetJournalSetting(ctx, owner)
	if err != nil {
		return nil, journalError(err)
	}
	return &v1pb.JournalSettings{Owner: strconv.Itoa(int(owner)), TimeZone: zone}, nil
}
func (s *APIV1Service) UpdateJournalSettings(ctx context.Context, r *v1pb.UpdateJournalSettingsRequest) (*v1pb.JournalSettings, error) {
	owner, err := requireJournalOwner(ctx, r.ExpectedOwner, true)
	if err != nil {
		return nil, err
	}
	if r.TimeZone == "" || r.TimeZone == "Local" {
		return nil, status.Error(codes.InvalidArgument, "IANA time zone required")
	}
	if _, err := time.LoadLocation(r.TimeZone); err != nil {
		return nil, status.Error(codes.InvalidArgument, "invalid IANA time zone")
	}
	if err := s.Store.SetJournalSetting(ctx, owner, r.TimeZone); err != nil {
		return nil, journalError(err)
	}
	return &v1pb.JournalSettings{Owner: r.ExpectedOwner, TimeZone: r.TimeZone}, nil
}
func (s *APIV1Service) listJournal(ctx context.Context, f *store.FindJournalEntries, size int32, token string) (*v1pb.ListJournalEntriesResponse, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	limit, offset, err := journalPagination(size, token)
	if err != nil {
		return nil, err
	}
	for _, d := range []string{f.StartDate, f.EndDate} {
		if d != "" {
			if err := validateJournalDate(d); err != nil {
				return nil, err
			}
		}
	}
	if f.StartDate != "" && f.EndDate != "" && f.StartDate > f.EndDate {
		return nil, status.Error(codes.InvalidArgument, "invalid date range")
	}
	f.CreatorID = owner
	f.Limit = limit + 1
	f.Offset = offset
	entries, err := s.Store.ListJournalEntries(ctx, f)
	if err != nil {
		return nil, journalError(err)
	}
	out := &v1pb.ListJournalEntriesResponse{}
	if len(entries) > limit {
		out.NextPageToken = strconv.Itoa(offset + limit)
		entries = entries[:limit]
	}
	for _, e := range entries {
		out.Entries = append(out.Entries, journalSummary(e))
	}
	return out, nil
}
func (s *APIV1Service) ListJournalEntries(ctx context.Context, r *v1pb.ListJournalEntriesRequest) (*v1pb.ListJournalEntriesResponse, error) {
	return s.listJournal(ctx, &store.FindJournalEntries{StartDate: r.StartDate, EndDate: r.EndDate, Deleted: r.Trashed}, r.PageSize, r.PageToken)
}
func (s *APIV1Service) SearchJournalEntries(ctx context.Context, r *v1pb.SearchJournalEntriesRequest) (*v1pb.ListJournalEntriesResponse, error) {
	if strings.TrimSpace(r.Query) == "" || len(r.Query) > 1024 {
		return nil, status.Error(codes.InvalidArgument, "search query required, maximum 1024 bytes")
	}
	return s.listJournal(ctx, &store.FindJournalEntries{Search: r.Query}, r.PageSize, r.PageToken)
}
func (s *APIV1Service) ListJournalDates(ctx context.Context, r *v1pb.ListJournalDatesRequest) (*v1pb.ListJournalDatesResponse, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	if r.StartDate == "" && r.EndDate == "" {
		zone, err := s.Store.GetJournalSetting(ctx, owner)
		if err != nil {
			return nil, journalError(err)
		}
		location := time.UTC
		if zone != "" {
			if loc, err := time.LoadLocation(zone); err == nil {
				location = loc
			}
		}
		now := time.Now().In(location)
		first := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, location)
		r = &v1pb.ListJournalDatesRequest{StartDate: first.Format("2006-01-02"), EndDate: first.AddDate(0, 1, -1).Format("2006-01-02")}
	}
	if err := validateJournalDate(r.StartDate); err != nil {
		return nil, err
	}
	if err := validateJournalDate(r.EndDate); err != nil {
		return nil, err
	}
	start, _ := time.Parse("2006-01-02", r.StartDate)
	end, _ := time.Parse("2006-01-02", r.EndDate)
	if end.Before(start) || end.Sub(start) > 366*24*time.Hour {
		return nil, status.Error(codes.InvalidArgument, "date range exceeds one year")
	}
	counts, err := s.Store.JournalDateCounts(ctx, owner, r.StartDate, r.EndDate)
	if err != nil {
		return nil, journalError(err)
	}
	out := &v1pb.ListJournalDatesResponse{}
	for date, count := range counts {
		out.Dates = append(out.Dates, &v1pb.JournalDate{Date: date, Count: int32(count)})
	}
	slices.SortFunc(out.Dates, func(a, b *v1pb.JournalDate) int { return cmp.Compare(a.Date, b.Date) })
	return out, nil
}
func (s *APIV1Service) GetJournalEntry(ctx context.Context, r *v1pb.GetJournalEntryRequest) (*v1pb.JournalEntry, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	if !validJournalUID(r.Uid) {
		return nil, status.Error(codes.InvalidArgument, "invalid entry UID")
	}
	e, err := s.Store.GetJournalEntry(ctx, owner, r.Uid)
	if err != nil {
		return nil, journalError(err)
	}
	if e == nil {
		return nil, journalError(store.ErrJournalNotFound)
	}
	return &v1pb.JournalEntry{Metadata: journalSummary(e), Content: e.Content, AttachmentUids: e.AttachmentUIDs}, nil
}
func (s *APIV1Service) mutateJournal(ctx context.Context, expected string, m *store.JournalMutation) (*v1pb.JournalMutationResult, error) {
	owner, err := requireJournalOwner(ctx, expected, true)
	if err != nil {
		return nil, err
	}
	if !validJournalUID(m.UID) || !validJournalUID(m.RequestID) {
		return nil, status.Error(codes.InvalidArgument, "entry UID and request_id must be UUIDs")
	}
	if m.Operation != "create" && m.ExpectedVersion <= 0 {
		return nil, status.Error(codes.InvalidArgument, "expected_version required")
	}
	if m.Operation == "create" || m.Operation == "update" {
		if err := validateJournalContent(m); err != nil {
			return nil, err
		}
	}
	if m.Operation == "restore_revision" && !validJournalUID(m.RevisionUID) {
		return nil, status.Error(codes.InvalidArgument, "invalid revision UID")
	}
	m.CreatorID = owner
	res, err := s.Store.ApplyJournalMutation(ctx, m)
	if err != nil {
		if errors.Is(err, store.ErrJournalConflict) {
			current, getErr := s.Store.GetJournalEntry(ctx, owner, m.UID)
			if getErr == nil && current != nil {
				st, detailErr := status.New(codes.Aborted, "JOURNAL_VERSION_CONFLICT").WithDetails(&errdetails.ErrorInfo{Reason: "JOURNAL_VERSION_CONFLICT", Domain: "memos.journal", Metadata: map[string]string{"current_version": strconv.FormatInt(current.Version, 10)}})
				if detailErr == nil {
					return nil, st.Err()
				}
			}
		}
		return nil, journalError(err)
	}
	return &v1pb.JournalMutationResult{Uid: res.UID, Version: res.Version, Trashed: res.DeletedTs > 0, Purged: res.Purged}, nil
}
func (s *APIV1Service) CreateJournalEntry(ctx context.Context, r *v1pb.CreateJournalEntryRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "create", UID: r.Uid, RequestID: r.RequestId, EntryDate: r.EntryDate, Title: r.Title, Content: r.Content, AttachmentUIDs: r.AttachmentUids})
}
func (s *APIV1Service) UpdateJournalEntry(ctx context.Context, r *v1pb.UpdateJournalEntryRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "update", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion, EntryDate: r.EntryDate, Title: r.Title, Content: r.Content, AttachmentUIDs: r.AttachmentUids, Checkpoint: r.Checkpoint})
}
func (s *APIV1Service) RestoreJournalRevision(ctx context.Context, r *v1pb.RestoreJournalRevisionRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "restore_revision", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion, RevisionUID: r.RevisionUid})
}
func (s *APIV1Service) ListJournalRevisions(ctx context.Context, r *v1pb.ListJournalRevisionsRequest) (*v1pb.ListJournalRevisionsResponse, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	if !validJournalUID(r.Uid) {
		return nil, status.Error(codes.InvalidArgument, "invalid entry UID")
	}
	limit, offset, err := journalPagination(r.PageSize, r.PageToken)
	if err != nil {
		return nil, err
	}
	rows, err := s.Store.ListJournalRevisions(ctx, owner, r.Uid)
	if err != nil {
		return nil, journalError(err)
	}
	out := &v1pb.ListJournalRevisionsResponse{}
	if offset >= len(rows) {
		return out, nil
	}
	rows = rows[offset:]
	if len(rows) > limit {
		out.NextPageToken = strconv.Itoa(offset + limit)
		rows = rows[:limit]
	}
	for _, row := range rows {
		out.Revisions = append(out.Revisions, journalRevision(row, false))
	}
	return out, nil
}
func (s *APIV1Service) GetJournalRevision(ctx context.Context, r *v1pb.GetJournalRevisionRequest) (*v1pb.JournalRevision, error) {
	owner, err := requireJournalOwner(ctx, "", false)
	if err != nil {
		return nil, err
	}
	if !validJournalUID(r.Uid) || !validJournalUID(r.RevisionUid) {
		return nil, status.Error(codes.InvalidArgument, "invalid revision UID")
	}
	row, err := s.Store.GetJournalRevision(ctx, owner, r.Uid, r.RevisionUid)
	if err != nil {
		return nil, journalError(err)
	}
	if row == nil {
		return nil, journalError(store.ErrJournalNotFound)
	}
	return journalRevision(row, true), nil
}
func (s *APIV1Service) TrashJournalEntry(ctx context.Context, r *v1pb.JournalActionRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "trash", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion})
}
func (s *APIV1Service) RestoreJournalEntry(ctx context.Context, r *v1pb.JournalActionRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "restore", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion})
}
func (s *APIV1Service) PurgeJournalEntry(ctx context.Context, r *v1pb.JournalActionRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "purge", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion})
}
func (s *APIV1Service) CheckpointJournalEntry(ctx context.Context, r *v1pb.JournalActionRequest) (*v1pb.JournalMutationResult, error) {
	return s.mutateJournal(ctx, r.ExpectedOwner, &store.JournalMutation{Operation: "checkpoint", UID: r.Uid, RequestID: r.RequestId, ExpectedVersion: r.ExpectedVersion})
}
