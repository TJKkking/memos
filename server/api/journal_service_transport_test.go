package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"testing"
	"uuid"

	"github.com/stretchr/testify/require"

	apipb "github.com/usememos/memos/proto/gen/api"
	storepb "github.com/usememos/memos/proto/gen/store"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

func TestJournalTransportPrivacyMatrix(t *testing.T) {
	s := newIntegrationService(t)
	ctx, owner := journalTestOwner(t, s)
	ownerID := auth.GetUserClaims(ctx).UserID
	uid, imageUID := uuid.NewV4().String(), uuid.NewV4().String()
	image := &store.JournalAttachment{UID: imageUID, CreatorID: ownerID, EntryUID: uid, Filename: "private.png", Type: "image/png", Size: 3, StorageType: "LOCAL", Reference: "journal/" + owner + "/" + imageUID + ".png", ContentHash: "synthetic"}
	_, err := s.Store.ReserveJournalAttachment(ctx, image)
	require.NoError(t, err)
	require.NoError(t, s.writeJournalImage(ctx, image, []byte("img")))
	require.NoError(t, s.Store.CompleteJournalAttachment(ctx, ownerID, imageUID))
	_, err = s.CreateJournalEntry(ctx, &apipb.CreateJournalEntryRequest{Uid: uid, ExpectedOwner: owner, RequestId: uuid.NewV4().String(), EntryDate: "2026-09-07", Content: "private-marker ![x](journal-attachment:" + imageUID + ")", AttachmentUids: []string{imageUID}})
	require.NoError(t, err)
	revisions, err := s.ListJournalRevisions(ctx, &apipb.ListJournalRevisionsRequest{Uid: uid})
	require.NoError(t, err)
	rid := revisions.Revisions[0].Uid
	pat := auth.GeneratePersonalAccessToken()
	require.NoError(t, s.Store.AddUserPersonalAccessToken(ctx, ownerID, &storepb.PersonalAccessTokensUserSetting_PersonalAccessToken{TokenId: uuid.NewV4().String(), TokenHash: auth.HashPersonalAccessToken(pat)}))
	e, err := s.NewHandler(context.Background())
	require.NoError(t, err)
	// Every RPC requires a browser session, even if a future method
	// introduces a new route or uses an empty request.
	for _, method := range apipb.JournalService_ServiceDesc.Methods {
		procedure := "/" + apipb.JournalService_ServiceDesc.ServiceName + "/" + method.MethodName
		require.False(t, IsPublicMethod(procedure), procedure)
		require.False(t, IsAuthBootstrapMethod(procedure), procedure)
		r := httptest.NewRequest("POST", procedure, bytes.NewBufferString("{}"))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+pat)
		w := httptest.NewRecorder()
		e.ServeHTTP(w, r)
		require.Equal(t, 401, w.Code, procedure)
		require.Contains(t, w.Header().Get("Cache-Control"), "no-store", procedure)
	}

	type identity struct {
		name, token, owner string
		anonymous          bool
	}
	identities := []identity{{name: "anonymous", anonymous: true}, {name: "PAT", token: pat, anonymous: true}}
	for _, role := range []store.Role{store.RoleUser, store.RoleAdmin} {
		u, err := s.Store.CreateUser(ctx, &store.User{Username: "other" + string(role), Role: role})
		require.NoError(t, err)
		token, _, err := auth.GenerateAccessTokenV2(u.ID, u.Username, string(role), "NORMAL", u.PasswordHash, []byte(s.Secret))
		require.NoError(t, err)
		identities = append(identities, identity{name: string(role), token: token, owner: strconv.Itoa(int(u.ID))})
	}
	for _, identity := range identities {
		t.Run(identity.name, func(t *testing.T) {
			action := map[string]any{"uid": uid, "expectedOwner": identity.owner, "requestId": uuid.NewV4().String(), "expectedVersion": "1"}
			create := map[string]any{"uid": uuid.NewV4().String(), "expectedOwner": owner, "requestId": uuid.NewV4().String(), "entryDate": "2026-09-07", "content": "must-not-write"}
			tests := []struct {
				method, path string
				body         any
				denied       int
			}{
				{"GET", "/api/journal/entries/" + uid, nil, 404},
				{"GET", "/api/journal/entries/" + uid + "/revisions", nil, 404},
				{"GET", "/api/journal/entries/" + uid + "/revisions/" + rid, nil, 404},
				{"POST", "/api/journal/entries", create, 403},
				{"POST", "/api/journal/entries/" + uid + ":trash", action, 404},
				{"POST", "/memos.api.JournalService/GetJournalEntry", map[string]any{"uid": uid}, 404},
				{"POST", "/memos.api.JournalService/GetJournalRevision", map[string]any{"uid": uid, "revisionUid": rid}, 404},
				{"POST", "/memos.api.JournalService/CreateJournalEntry", create, 403},
				{"POST", "/memos.api.JournalService/TrashJournalEntry", action, 404},
				{"GET", "/file/journal/" + imageUID, nil, 404},
				{"POST", "/api/journal:export", map[string]any{}, 200},
			}
			for _, test := range tests {
				body, _ := json.Marshal(test.body)
				r := httptest.NewRequest(test.method, test.path, bytes.NewReader(body))
				r.Header.Set("Content-Type", "application/json")
				if identity.token != "" {
					r.Header.Set("Authorization", "Bearer "+identity.token)
				}
				w := httptest.NewRecorder()
				e.ServeHTTP(w, r)
				expected := test.denied
				if identity.anonymous {
					expected = 401
				}
				require.Equal(t, expected, w.Code, "%s %s: %s", test.method, test.path, w.Body.String())
				require.Contains(t, w.Header().Get("Cache-Control"), "no-store")
				require.NotContains(t, w.Body.String(), "private-marker")
				require.NotContains(t, w.Body.String(), imageUID)
			}
		})
	}
}
