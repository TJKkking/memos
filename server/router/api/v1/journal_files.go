package v1

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	_ "image/gif"  // Register supported image decoders for content validation.
	_ "image/jpeg" // Register JPEG dimensions validation.
	_ "image/png"  // Register PNG dimensions validation.
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/labstack/echo/v5"
	"github.com/pkg/errors"
	_ "golang.org/x/image/webp" // Register WebP dimensions validation.
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"

	"github.com/usememos/memos/internal/storage/s3"
	storepb "github.com/usememos/memos/proto/gen/store"
	"github.com/usememos/memos/server/auth"
	"github.com/usememos/memos/store"
)

const journalMaxImage = 20 << 20

var journalImageMIMEs = map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}

type journalFileLocks struct{ locks sync.Map }

func (l *journalFileLocks) lock(uid string) func() {
	value, _ := l.locks.LoadOrStore(uid, &sync.Mutex{})
	// The map is private and only stores per-image mutexes.
	mutex, ok := value.(*sync.Mutex)
	if !ok {
		panic("invalid journal image lock")
	}
	mutex.Lock()
	return mutex.Unlock
}

func journalNoStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}
func (s *APIV1Service) registerJournalHTTP(e *echo.Echo) http.Handler {
	authorizer := NewAuthorizer(s.Store, s.Secret, s.Profile)
	wrap := func(fn func(http.ResponseWriter, *http.Request)) http.Handler {
		return journalNoStore(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			result := authorizer.Authenticate(r.Context(), r.Header.Get("Authorization"))
			ctx := auth.ApplyToContext(r.Context(), result)
			if _, err := requireJournalOwner(ctx, "", false); err != nil {
				journalHTTPError(w, err)
				return
			}
			fn(w, r.WithContext(ctx))
		}))
	}
	e.POST("/api/v1/journal/attachments", echo.WrapHandler(wrap(s.uploadJournalImage)))
	e.DELETE("/api/v1/journal/attachments/:uid", echo.WrapHandler(wrap(s.cancelJournalImage)))
	e.GET("/file/journal/:uid", echo.WrapHandler(wrap(s.downloadJournalImage)))
	// Echo interprets a literal colon as a parameter. Dispatch this custom verb
	// by its exact path at the gateway boundary instead.
	return wrap(s.exportJournal)
}
func journalHTTPError(w http.ResponseWriter, err error) {
	st := status.Convert(err)
	var code int
	switch st.Code() {
	case codes.InvalidArgument:
		code = 400
	case codes.Unauthenticated:
		code = 401
	case codes.PermissionDenied:
		code = 403
	case codes.NotFound:
		code = 404
	case codes.Aborted:
		code = 409
	case codes.FailedPrecondition:
		code = 412
	case codes.ResourceExhausted:
		code = 413
	default:
		code = http.StatusInternalServerError
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"code": int(st.Code()), "message": st.Message()})
}
func (s *APIV1Service) uploadJournalImage(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, journalMaxImage+(1<<20))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid image upload"))
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	owner, err := requireJournalOwner(r.Context(), r.FormValue("expected_owner"), true)
	if err != nil {
		journalHTTPError(w, err)
		return
	}
	uid, entryUID := r.FormValue("uid"), r.FormValue("entry_uid")
	if !validJournalUID(uid) || !validJournalUID(entryUID) || !validJournalUID(r.FormValue("request_id")) {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid upload identifiers"))
		return
	}
	release := s.journalFiles.lock(uid)
	defer release()
	lifecycleRelease := s.Store.LockJournalExport(owner)
	defer lifecycleRelease()
	file, header, err := r.FormFile("file")
	if err != nil {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "image required"))
		return
	}
	defer file.Close()
	blob, err := io.ReadAll(io.LimitReader(file, journalMaxImage+1))
	if err != nil || len(blob) > journalMaxImage || len(blob) == 0 {
		journalHTTPError(w, status.Error(codes.ResourceExhausted, "image exceeds 20 MiB"))
		return
	}
	mimeType := http.DetectContentType(blob)
	ext, ok := journalImageMIMEs[mimeType]
	if !ok {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "only JPEG, PNG, GIF and WebP are supported"))
		return
	}
	config, _, decodeErr := image.DecodeConfig(bytes.NewReader(blob))
	if decodeErr != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 100_000_000 {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid image content or dimensions"))
		return
	}
	sum := sha256.Sum256(blob)
	a := &store.JournalAttachment{UID: uid, EntryUID: entryUID, CreatorID: owner, Filename: filepath.Base(header.Filename), Type: mimeType, Size: int64(len(blob)), ContentHash: hex.EncodeToString(sum[:]), StorageType: "LOCAL", Reference: "journal/" + strconv.Itoa(int(owner)) + "/" + uid + ext, Status: "UPLOADING"}
	setting, err := s.Store.GetInstanceStorageSetting(r.Context())
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	if setting.StorageType == storepb.InstanceStorageSetting_S3 {
		if setting.S3Config == nil {
			journalHTTPError(w, status.Error(codes.FailedPrecondition, "image storage unavailable"))
			return
		}
		a.StorageType = "S3"
		config, err := protojson.Marshal(setting.S3Config)
		if err != nil {
			journalHTTPError(w, journalError(err))
			return
		}
		a.Payload = string(config)
	}
	a, err = s.Store.ReserveJournalAttachment(r.Context(), a)
	if err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	if a.Status != "READY" && a.Status != "BOUND" {
		if err = s.writeJournalImage(r.Context(), a, blob); err != nil {
			journalHTTPError(w, status.Error(codes.Internal, "image upload failed; retry with the same identifiers"))
			return
		}
		if err = s.Store.CompleteJournalAttachment(r.Context(), owner, uid); err != nil {
			journalHTTPError(w, journalError(err))
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"uid": a.UID, "entryUid": a.EntryUID, "mimeType": a.Type, "size": a.Size})
}
func journalObjectValid(a *store.JournalAttachment) bool {
	ext := filepath.Ext(a.Reference)
	allowed := ext == ".png" || ext == ".jpg" || ext == ".gif" || ext == ".webp"
	return validJournalUID(a.UID) && a.CreatorID > 0 && allowed && a.Reference == "journal/"+strconv.Itoa(int(a.CreatorID))+"/"+a.UID+ext
}
func journalS3(ctx context.Context, a *store.JournalAttachment) (*s3.Client, error) {
	config := &storepb.StorageS3Config{}
	if err := protojson.Unmarshal([]byte(a.Payload), config); err != nil {
		return nil, errors.New("invalid journal object configuration")
	}
	return s3.NewClient(ctx, config)
}
func (s *APIV1Service) writeJournalImage(ctx context.Context, a *store.JournalAttachment, blob []byte) error {
	if !journalObjectValid(a) {
		return errors.New("invalid journal object")
	}
	if a.StorageType == "S3" {
		client, err := journalS3(ctx, a)
		if err != nil {
			return err
		}
		_, err = client.UploadObject(ctx, a.Reference, a.Type, bytes.NewReader(blob))
		return err
	}
	if a.StorageType != "LOCAL" {
		return errors.New("unsupported journal storage")
	}
	path := filepath.Join(s.Profile.Data, filepath.FromSlash(a.Reference))
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	return os.WriteFile(path, blob, 0600)
}
func (s *APIV1Service) openJournalImage(ctx context.Context, a *store.JournalAttachment) (io.ReadCloser, error) {
	if !journalObjectValid(a) {
		return nil, errors.New("invalid journal object")
	}
	if a.StorageType == "S3" {
		client, err := journalS3(ctx, a)
		if err != nil {
			return nil, err
		}
		return client.GetObjectStream(ctx, a.Reference)
	}
	if a.StorageType != "LOCAL" {
		return nil, errors.New("unsupported journal storage")
	}
	return os.Open(filepath.Join(s.Profile.Data, filepath.FromSlash(a.Reference)))
}
func (s *APIV1Service) removeJournalImage(ctx context.Context, a *store.JournalAttachment) error {
	if !journalObjectValid(a) {
		return errors.New("invalid journal object")
	}
	if a.StorageType == "S3" {
		client, err := journalS3(ctx, a)
		if err != nil {
			return err
		}
		return client.DeleteObject(ctx, a.Reference)
	}
	if a.StorageType != "LOCAL" {
		return errors.New("unsupported journal storage")
	}
	err := os.Remove(filepath.Join(s.Profile.Data, filepath.FromSlash(a.Reference)))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func (s *APIV1Service) downloadJournalImage(w http.ResponseWriter, r *http.Request) {
	owner, _ := requireJournalOwner(r.Context(), "", false)
	uid := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	if !validJournalUID(uid) {
		journalHTTPError(w, status.Error(codes.NotFound, "journal image not found"))
		return
	}
	release := s.Store.LockJournalExport(owner)
	defer release()
	a, err := s.Store.GetJournalAttachment(r.Context(), owner, uid)
	if err != nil || a == nil || (a.Status != "READY" && a.Status != "BOUND") {
		journalHTTPError(w, status.Error(codes.NotFound, "journal image not found"))
		return
	}
	reader, err := s.openJournalImage(r.Context(), a)
	if err != nil {
		journalHTTPError(w, status.Error(codes.NotFound, "journal image unavailable"))
		return
	}
	defer reader.Close()
	w.Header().Set("Content-Type", a.Type)
	w.Header().Set("Content-Length", strconv.FormatInt(a.Size, 10))
	_, _ = io.Copy(w, reader)
}
func (s *APIV1Service) cancelJournalImage(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedOwner string `json:"expected_owner"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid request"))
		return
	}
	owner, err := requireJournalOwner(r.Context(), body.ExpectedOwner, true)
	if err != nil {
		journalHTTPError(w, err)
		return
	}
	uid := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	if !validJournalUID(uid) {
		journalHTTPError(w, status.Error(codes.InvalidArgument, "invalid image UID"))
		return
	}
	release := s.journalFiles.lock(uid)
	defer release()
	if err := s.Store.CancelJournalAttachment(r.Context(), owner, uid); err != nil {
		journalHTTPError(w, journalError(err))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// RunJournalCleanup retries exact-object deletion receipts until shutdown.
func (s *APIV1Service) RunJournalCleanup(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		s.cleanJournalFiles(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func (s *APIV1Service) cleanJournalFiles(ctx context.Context) {
	_ = s.Store.SweepJournalStaging(ctx)
	rows, err := s.Store.ListJournalCleanup(ctx, 100)
	if err != nil {
		return
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return
		}
		release := s.journalFiles.lock(row.UID)
		err := s.removeJournalImage(ctx, &row.JournalAttachment)
		_ = s.Store.FinishJournalCleanup(ctx, row.UID, err == nil)
		release()
	}
}
