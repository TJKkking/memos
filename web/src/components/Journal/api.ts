import { getRequestToken } from "@/connect";
import { validateJournalExport } from "./export-validation";
import { JournalError, type JournalIdentity, tokenSubject } from "./identity";
import type { JournalDraft, JournalEntry, JournalMutationResult, JournalPendingSave, JournalRevision, JournalSummary } from "./types";
import { attachmentUids } from "./types";

export class JournalAPI {
  private responses = new WeakMap<Response, () => void>();
  private actionRequests = new Map<string, string>();
  constructor(readonly identity: JournalIdentity) {}
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    this.identity.assert();
    const token = await getRequestToken();
    this.identity.assert();
    init.signal?.throwIfAborted();
    if (tokenSubject(token) !== this.identity.owner) {
      this.identity.freeze();
      throw new JournalError("登录已失效", "identity");
    }
    const controller = this.identity.controller();
    const abort = () => controller.abort();
    const release = () => {
      init.signal?.removeEventListener("abort", abort);
      this.identity.release(controller);
    };
    init.signal?.addEventListener("abort", abort);
    try {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const response = await fetch(path, { ...init, headers, signal: controller.signal, cache: "no-store", credentials: "omit" });
      this.identity.assert();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          this.identity.freeze();
          throw new JournalError("登录已失效，未同步内容保留在原账号的本机副本中", "identity");
        }
        const data = (await response.json().catch(() => ({}))) as { message?: string; code?: number };
        throw new JournalError(
          data.message || `记录请求失败 (${response.status})`,
          response.status === 409 || response.status === 412 || response.status === 404 || data.code === 9 || data.code === 10
            ? "conflict"
            : response.status === 400
              ? "invalid"
              : "network",
        );
      }
      this.responses.set(response, release);
      return response;
    } catch (error) {
      release();
      throw error;
    }
  }
  private async read<T>(response: Response, consume: (response: Response) => Promise<T>): Promise<T> {
    const release = this.responses.get(response);
    try {
      const result = await consume(response);
      this.identity.assert();
      return result;
    } finally {
      release?.();
      this.responses.delete(response);
    }
  }
  async json<T>(path: string, body?: unknown, method = "POST"): Promise<T> {
    const response = await this.fetch(
      path,
      body === undefined ? {} : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    );
    return this.read(response, (value) => value.json() as Promise<T>);
  }
  settings = () => this.json<{ owner: string; timeZone: string }>("/api/v1/journal/settings");
  setTimeZone = (timeZone: string) =>
    this.json<{ owner: string; timeZone: string }>("/api/v1/journal/settings", { expectedOwner: this.identity.owner, timeZone }, "PATCH");
  list(params: { startDate?: string; endDate?: string; trashed?: boolean; pageToken?: string }) {
    const query = new URLSearchParams({ page_size: "30" });
    if (params.startDate) query.set("start_date", params.startDate);
    if (params.endDate) query.set("end_date", params.endDate);
    if (params.trashed) query.set("trashed", "true");
    if (params.pageToken) query.set("page_token", params.pageToken);
    return this.json<{ entries: JournalSummary[]; nextPageToken?: string }>(`/api/v1/journal/entries?${query}`);
  }
  search = (query: string, pageToken = "") =>
    this.json<{ entries: JournalSummary[]; nextPageToken?: string }>("/api/v1/journal:search", { query, pageToken, pageSize: 30 });
  dates = (start: string, end: string) =>
    this.json<{ dates: { date: string; count: number }[] }>(`/api/v1/journal/dates?start_date=${start}&end_date=${end}`);
  entry = (uid: string) => this.json<JournalEntry>(`/api/v1/journal/entries/${uid}`);
  save(draft: JournalDraft, pending: JournalPendingSave) {
    if (pending.checkpointOnly) return this.action(draft.uid, pending.expectedVersion, "checkpoint", undefined, pending.requestId);
    return this.json<JournalMutationResult>(
      `/api/v1/journal/entries${pending.create ? "" : `/${draft.uid}`}`,
      {
        uid: draft.uid,
        expectedOwner: draft.owner,
        requestId: pending.requestId,
        ...pending.fields,
        attachmentUids: attachmentUids(pending.fields.content),
        ...(!pending.create ? { expectedVersion: pending.expectedVersion, checkpoint: pending.checkpoint } : {}),
      },
      pending.create ? "POST" : "PATCH",
    );
  }
  action(
    uid: string,
    version: string,
    action: "trash" | "restore" | "checkpoint" | "restoreRevision" | "purge",
    revisionUid?: string,
    requestId?: string,
  ) {
    const key = JSON.stringify([uid, version, action, revisionUid]);
    const id = requestId ?? this.actionRequests.get(key) ?? crypto.randomUUID();
    this.actionRequests.set(key, id);
    const body = {
      uid,
      expectedOwner: this.identity.owner,
      expectedVersion: version,
      requestId: id,
      ...(revisionUid ? { revisionUid } : {}),
    };
    if (action === "purge") {
      const query = new URLSearchParams({ expected_owner: body.expectedOwner, expected_version: version, request_id: body.requestId });
      return this.json<JournalMutationResult>(`/api/v1/journal/entries/${uid}?${query}`, {}, "DELETE");
    }
    return this.json<JournalMutationResult>(`/api/v1/journal/entries/${uid}:${action}`, body);
  }
  revisions = (uid: string, pageToken = "") =>
    this.json<{ revisions: JournalRevision[]; nextPageToken?: string }>(
      `/api/v1/journal/entries/${uid}/revisions?page_size=30&page_token=${encodeURIComponent(pageToken)}`,
    );
  revision = (uid: string, revision: string) => this.json<JournalRevision>(`/api/v1/journal/entries/${uid}/revisions/${revision}`);
  async upload(draft: JournalDraft, image: JournalDraft["images"][number]): Promise<void> {
    const data = new FormData();
    data.set("uid", image.uid);
    data.set("entry_uid", draft.uid);
    data.set("expected_owner", draft.owner);
    data.set("request_id", image.requestId);
    data.set("file", image.blob, image.name);
    await this.read(await this.fetch("/api/v1/journal/attachments", { method: "POST", body: data }), (response) => response.text());
  }
  async image(uid: string): Promise<Blob> {
    return this.read(await this.fetch(`/file/journal/${uid}`), (response) => response.blob());
  }
  async export(
    options: { startDate?: string; endDate?: string; includeHistory: boolean; includeTrash: boolean },
    signal?: AbortSignal,
  ): Promise<Blob> {
    const response = await this.fetch("/api/v1/journal:export", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        start_date: options.startDate,
        end_date: options.endDate,
        include_history: options.includeHistory,
        include_trash: options.includeTrash,
      }),
    });
    const blob = await this.read(response, (value) => value.blob());
    if (blob.size < 22) throw new JournalError("导出文件不完整，请重试");
    const signature = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    if (signature[0] !== 0x50 || signature[1] !== 0x4b) throw new JournalError("导出响应不是 ZIP 文件");
    await validateJournalExport(blob, signal);
    this.identity.assert();
    return blob;
  }
}
