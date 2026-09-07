package v1

import (
	"context"

	"connectrpc.com/connect"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"

	v1pb "github.com/usememos/memos/proto/gen/api/v1"
)

func (s *ConnectServiceHandler) GetJournalSettings(ctx context.Context, r *connect.Request[v1pb.GetJournalSettingsRequest]) (*connect.Response[v1pb.JournalSettings], error) {
	res, err := s.APIV1Service.GetJournalSettings(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) UpdateJournalSettings(ctx context.Context, r *connect.Request[v1pb.UpdateJournalSettingsRequest]) (*connect.Response[v1pb.JournalSettings], error) {
	res, err := s.APIV1Service.UpdateJournalSettings(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) ListJournalEntries(ctx context.Context, r *connect.Request[v1pb.ListJournalEntriesRequest]) (*connect.Response[v1pb.ListJournalEntriesResponse], error) {
	res, err := s.APIV1Service.ListJournalEntries(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) SearchJournalEntries(ctx context.Context, r *connect.Request[v1pb.SearchJournalEntriesRequest]) (*connect.Response[v1pb.ListJournalEntriesResponse], error) {
	res, err := s.APIV1Service.SearchJournalEntries(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) ListJournalDates(ctx context.Context, r *connect.Request[v1pb.ListJournalDatesRequest]) (*connect.Response[v1pb.ListJournalDatesResponse], error) {
	res, err := s.APIV1Service.ListJournalDates(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) GetJournalEntry(ctx context.Context, r *connect.Request[v1pb.GetJournalEntryRequest]) (*connect.Response[v1pb.JournalEntry], error) {
	res, err := s.APIV1Service.GetJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) CreateJournalEntry(ctx context.Context, r *connect.Request[v1pb.CreateJournalEntryRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.CreateJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) UpdateJournalEntry(ctx context.Context, r *connect.Request[v1pb.UpdateJournalEntryRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.UpdateJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) TrashJournalEntry(ctx context.Context, r *connect.Request[v1pb.JournalActionRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.TrashJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) RestoreJournalEntry(ctx context.Context, r *connect.Request[v1pb.JournalActionRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.RestoreJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) PurgeJournalEntry(ctx context.Context, r *connect.Request[v1pb.JournalActionRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.PurgeJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) CheckpointJournalEntry(ctx context.Context, r *connect.Request[v1pb.JournalActionRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.CheckpointJournalEntry(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) ListJournalRevisions(ctx context.Context, r *connect.Request[v1pb.ListJournalRevisionsRequest]) (*connect.Response[v1pb.ListJournalRevisionsResponse], error) {
	res, err := s.APIV1Service.ListJournalRevisions(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) GetJournalRevision(ctx context.Context, r *connect.Request[v1pb.GetJournalRevisionRequest]) (*connect.Response[v1pb.JournalRevision], error) {
	res, err := s.APIV1Service.GetJournalRevision(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}
func (s *ConnectServiceHandler) RestoreJournalRevision(ctx context.Context, r *connect.Request[v1pb.RestoreJournalRevisionRequest]) (*connect.Response[v1pb.JournalMutationResult], error) {
	res, err := s.APIV1Service.RestoreJournalRevision(ctx, r.Msg)
	if err != nil {
		return nil, convertJournalGRPCError(err)
	}
	out := connect.NewResponse(res)
	out.Header().Set("Cache-Control", "private, no-store")
	return out, nil
}

func convertJournalGRPCError(err error) error {
	converted := convertGRPCError(err)
	connectError, ok := converted.(*connect.Error)
	if !ok {
		return converted
	}
	for _, detail := range status.Convert(err).Details() {
		if message, ok := detail.(proto.Message); ok {
			if d, e := connect.NewErrorDetail(message); e == nil {
				connectError.AddDetail(d)
			}
		}
	}
	return connectError
}
