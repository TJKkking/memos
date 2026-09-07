package test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	awss3 "github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	storages3 "github.com/usememos/memos/internal/storage/s3"
	storepb "github.com/usememos/memos/proto/gen/store"
)

func journalJSON(t *testing.T, inst *instance, method, path, token string, body any, want int) map[string]any {
	t.Helper()
	code, payload := inst.do(t, method, path, token, body)
	require.Equal(t, want, code, "%s %s: %s", method, path, payload)
	result := map[string]any{}
	require.NoError(t, json.Unmarshal(payload, &result))
	return result
}

func journalBinary(t *testing.T, inst *instance, method, path, token, contentType string, data []byte, want int) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), method, inst.baseURL+path, bytes.NewReader(data))
	require.NoError(t, err)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := inst.client.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	payload, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.Equal(t, want, resp.StatusCode, "%s %s: %s", method, path, payload)
	require.Contains(t, resp.Header.Get("Cache-Control"), "no-store")
	return payload
}

func TestJournalHTTPFlow(t *testing.T) {
	for _, storage := range []string{"local", "s3"} {
		t.Run(storage, func(t *testing.T) {
			if storage == "s3" && os.Getenv("JOURNAL_TEST_S3_ENDPOINT") == "" {
				t.Skip("requires isolated S3 test endpoint")
			}
			ctx := context.Background()
			inst := bootInstance(ctx, t, instanceOptions{})
			inst.createAdmin(t)
			token := inst.signIn(t)
			settings := journalJSON(t, inst, "GET", "/api/v1/journal/settings", token, nil, 200)
			owner, ownerOK := settings["owner"].(string)
			require.True(t, ownerOK)
			if storage == "s3" {
				config := &storepb.StorageS3Config{Endpoint: os.Getenv("JOURNAL_TEST_S3_ENDPOINT"), AccessKeyId: os.Getenv("JOURNAL_TEST_S3_ACCESS_KEY"), AccessKeySecret: os.Getenv("JOURNAL_TEST_S3_SECRET_KEY"), Region: "us-east-1", Bucket: "journal-test-" + uuid.NewString(), UsePathStyle: true}
				client, err := storages3.NewClient(ctx, config)
				require.NoError(t, err)
				_, err = client.Client.CreateBucket(ctx, &awss3.CreateBucketInput{Bucket: client.Bucket})
				require.NoError(t, err)
				// The endpoint and bucket are unique synthetic fixtures, never production storage.
				t.Cleanup(func() {
					objects, e := client.Client.ListObjectsV2(ctx, &awss3.ListObjectsV2Input{Bucket: client.Bucket})
					if e == nil {
						for _, object := range objects.Contents {
							_, _ = client.Client.DeleteObject(ctx, &awss3.DeleteObjectInput{Bucket: client.Bucket, Key: object.Key})
						}
					}
					_, _ = client.Client.DeleteBucket(ctx, &awss3.DeleteBucketInput{Bucket: client.Bucket})
				})
				_, err = inst.server.Store.UpsertInstanceSetting(ctx, &storepb.InstanceSetting{Key: storepb.InstanceSettingKey_STORAGE, Value: &storepb.InstanceSetting_StorageSetting{StorageSetting: &storepb.InstanceStorageSetting{StorageType: storepb.InstanceStorageSetting_S3, S3Config: config, UploadSizeLimitMb: 10}}})
				require.NoError(t, err)
			}
			pat, tokenOK := journalJSON(t, inst, "POST", "/api/v1/users/"+testAdminUsername+"/personalAccessTokens", token, map[string]any{"description": "journal isolation test", "expiresInDays": 1}, 200)["token"].(string)
			require.True(t, tokenOK)
			for _, unauthorized := range []string{"", pat} {
				journalBinary(t, inst, "GET", "/api/v1/journal/settings", unauthorized, "", nil, 401)
			}
			journalBinary(t, inst, "POST", "/memos.api.v1.JournalService/GetJournalSettings", pat, "application/json", []byte("{}"), 401)
			journalBinary(t, inst, "POST", "/memos.api.v1.JournalService/GetJournalSettings", token, "application/json", []byte("{}"), 200)
			uid, imageUID := uuid.NewString(), uuid.NewString()
			var pixels bytes.Buffer
			require.NoError(t, png.Encode(&pixels, image.NewRGBA(image.Rect(0, 0, 2, 2))))
			var upload bytes.Buffer
			multipartWriter := multipart.NewWriter(&upload)
			for key, value := range map[string]string{"uid": imageUID, "entry_uid": uid, "expected_owner": owner, "request_id": uuid.NewString()} {
				require.NoError(t, multipartWriter.WriteField(key, value))
			}
			part, err := multipartWriter.CreateFormFile("file", "private.png")
			require.NoError(t, err)
			_, err = part.Write(pixels.Bytes())
			require.NoError(t, err)
			require.NoError(t, multipartWriter.Close())
			journalBinary(t, inst, "POST", "/api/v1/journal/attachments", token, multipartWriter.FormDataContentType(), upload.Bytes(), 200)
			content := "Only in diary ![image](journal-attachment:" + imageUID + ")"
			create := map[string]any{"uid": uid, "expectedOwner": owner, "requestId": uuid.NewString(), "entryDate": "2026-09-07", "title": "private diary", "content": content, "attachmentUids": []string{imageUID}}
			ack := journalJSON(t, inst, "POST", "/api/v1/journal/entries", token, create, 200)
			require.Equal(t, ack, journalJSON(t, inst, "POST", "/api/v1/journal/entries", token, create, 200))
			require.Equal(t, pixels.Bytes(), journalBinary(t, inst, "GET", "/file/journal/"+imageUID, token, "", nil, 200))
			journalBinary(t, inst, "GET", "/file/journal/"+imageUID, pat, "", nil, 401)
			inst.createMemo(t, pat, "journal-regression", "ordinary clipper note")
			memos := journalJSON(t, inst, "GET", "/api/v1/memos", pat, nil, 200)
			encoded, err := json.Marshal(memos)
			require.NoError(t, err)
			require.NotContains(t, string(encoded), "private diary")
			require.NotContains(t, string(encoded), "Only in diary")
			journalJSON(t, inst, "POST", "/api/v1/journal/entries", token, map[string]any{"uid": uuid.NewString(), "expectedOwner": "999999", "requestId": uuid.NewString(), "entryDate": "2026-09-07", "content": "wrong owner"}, 403)
			second := journalJSON(t, inst, "POST", "/api/v1/journal/entries", token, map[string]any{"uid": uuid.NewString(), "expectedOwner": owner, "requestId": uuid.NewString(), "entryDate": "2026-09-07", "content": "second same-day entry"}, 200)
			require.NotEqual(t, uid, second["uid"])
			update := map[string]any{"expectedOwner": owner, "requestId": uuid.NewString(), "expectedVersion": ack["version"], "entryDate": "2026-09-07", "title": "updated", "content": "image removed in current version", "checkpoint": true}
			ack = journalJSON(t, inst, "PATCH", "/api/v1/journal/entries/"+uid, token, update, 200)
			update["requestId"] = uuid.NewString()
			journalJSON(t, inst, "PATCH", "/api/v1/journal/entries/"+uid, token, update, 409)
			journalBinary(t, inst, "GET", "/file/journal/"+imageUID, token, "", nil, 200)
			revisions := journalJSON(t, inst, "GET", "/api/v1/journal/entries/"+uid+"/revisions", token, nil, 200)
			require.NotEmpty(t, revisions["revisions"])
			archive := journalBinary(t, inst, "POST", "/api/v1/journal:export", token, "application/json", []byte(`{"include_history":true}`), 200)
			reader, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
			require.NoError(t, err)
			files := map[string][]byte{}
			for _, file := range reader.File {
				r, e := file.Open()
				require.NoError(t, e)
				files[strings.TrimPrefix(file.Name, "journal-export/")], e = io.ReadAll(r)
				require.NoError(t, e)
				require.NoError(t, r.Close())
			}
			var manifest struct {
				SHA256 map[string]string `json:"sha256"`
				Images map[string]string `json:"images"`
			}
			require.NoError(t, json.Unmarshal(files["manifest.json"], &manifest))
			require.NotEmpty(t, manifest.Images[imageUID])
			for name, expected := range manifest.SHA256 {
				actual := sha256.Sum256(files[name])
				require.Equal(t, expected, hex.EncodeToString(actual[:]), name)
			}
			// Cold backup restore on synthetic data verifies independent schema/data survive startup.
			originalData := inst.profile.Data
			inst.shutdown(ctx)
			restoredData := filepath.Join(t.TempDir(), "restored")
			require.NoError(t, os.CopyFS(restoredData, os.DirFS(originalData)))
			inst = bootInstance(ctx, t, instanceOptions{dataDir: restoredData})
			token = inst.signIn(t)
			detail := journalJSON(t, inst, "GET", "/api/v1/journal/entries/"+uid, token, nil, 200)
			require.Equal(t, "image removed in current version", detail["content"])
			journalBinary(t, inst, "GET", "/file/journal/"+imageUID, token, "", nil, 200)
			action := map[string]any{"expectedOwner": owner, "requestId": uuid.NewString(), "expectedVersion": ack["version"]}
			ack = journalJSON(t, inst, "POST", "/api/v1/journal/entries/"+uid+":trash", token, action, 200)
			action["requestId"] = uuid.NewString()
			action["expectedVersion"] = ack["version"]
			ack = journalJSON(t, inst, "POST", "/api/v1/journal/entries/"+uid+":restore", token, action, 200)
			action["requestId"] = uuid.NewString()
			action["expectedVersion"] = ack["version"]
			ack = journalJSON(t, inst, "POST", "/api/v1/journal/entries/"+uid+":trash", token, action, 200)
			journalJSON(t, inst, "DELETE", "/api/v1/journal/entries/"+uid+"?expectedOwner="+owner+"&requestId="+uuid.NewString()+"&expectedVersion="+ack["version"].(string), token, nil, 200)
			journalJSON(t, inst, "POST", "/api/v1/journal/entries", token, create, 400)
			journalBinary(t, inst, "GET", "/file/journal/"+imageUID, token, "", nil, 404)
		})
	}
}
