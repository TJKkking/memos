package api

import (
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	apipb "github.com/usememos/memos/proto/gen/api"
	"github.com/usememos/memos/store"
)

// Lists and searches expose metadata only. Reading a body is an explicit,
// separately authorized GetJournalEntry or GetJournalRevision request.
func journalSummary(e *store.JournalEntry) *apipb.JournalEntrySummary {
	m := &apipb.JournalEntrySummary{
		Uid:        e.UID,
		EntryDate:  e.EntryDate,
		Title:      e.Title,
		Version:    e.Version,
		CreateTime: timestamppb.New(time.Unix(e.CreatedTs, 0)),
		UpdateTime: timestamppb.New(time.Unix(e.UpdatedTs, 0)),
		ImageCount: int32(len(e.AttachmentUIDs)),
	}
	if e.DeletedTs > 0 {
		m.DeleteTime = timestamppb.New(time.Unix(e.DeletedTs, 0))
	}
	return m
}

func journalRevision(r *store.JournalRevision, body bool) *apipb.JournalRevision {
	result := &apipb.JournalRevision{
		Uid:           r.RevisionUID,
		EntryUid:      r.UID,
		SourceVersion: r.SourceVersion,
		EntryDate:     r.EntryDate,
		Title:         r.Title,
		Reason:        r.Reason,
		CreateTime:    timestamppb.New(time.Unix(r.CreatedTs, 0)),
	}
	if body {
		result.Content = r.Content
		result.AttachmentUids = r.AttachmentUIDs
	}
	return result
}
