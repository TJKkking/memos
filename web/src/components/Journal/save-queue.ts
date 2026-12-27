import type { JournalAPI } from "./api";
import { journalDrafts } from "./drafts";
import { JournalError } from "./identity";
import { attachmentUids, fingerprint, forkJournalDraft, type JournalDraft, type JournalFields, newJournalDraft } from "./types";

export type SaveState = "saved" | "dirty" | "saving" | "uploading" | "error" | "conflict" | "paused";
export interface QueueState {
  draft: JournalDraft;
  status: SaveState;
  error: string;
  storageError: string;
}
export interface DraftStorage {
  put(draft: JournalDraft): Promise<void>;
  remove(key: string): Promise<void>;
  removeIfUnchanged?: typeof journalDrafts.removeIfUnchanged;
}

// The pending request is immutable until acknowledged. Edits made during that
// request belong to a later snapshot and can never be cleared by its response.
export class JournalSaveQueue {
  private state: QueueState;
  private listeners = new Set<() => void>();
  private debounce?: ReturnType<typeof setTimeout>;
  private maximum?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<boolean>;
  private persistence: Promise<void> = Promise.resolve();
  private stopped = false;
  private checkpoint = false;
  private durableDraft?: JournalDraft;
  private retryNetwork = false;
  private unsubscribe: () => void;

  constructor(
    draft: JournalDraft,
    private api: JournalAPI,
    private storage: DraftStorage = journalDrafts,
    private ready: Promise<void> = Promise.resolve(),
  ) {
    draft = forkJournalDraft(draft);
    this.state = {
      draft,
      status: draft.conflictReason ? "conflict" : draft.pending || fingerprint(draft.fields) !== draft.savedFingerprint ? "dirty" : "saved",
      error: draft.conflictReason || "",
      storageError: "",
    };
    this.unsubscribe = api.identity.subscribe(() => this.pause());
  }
  snapshot = (): QueueState => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private emit(patch: Partial<QueueState> = {}): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  get dirty(): boolean {
    const { draft } = this.state;
    return !!draft.pending || fingerprint(draft.fields) !== draft.savedFingerprint || draft.images.length > 0;
  }
  get active(): boolean {
    return !this.stopped;
  }
  get canLeave(): boolean {
    return !this.dirty || this.durableDraft === this.state.draft;
  }
  get canRetry(): boolean {
    return !this.stopped && !this.api.identity.frozen && this.retryNetwork && this.state.status === "error";
  }
  private persist(): Promise<void> {
    // Serialize transactions, and inspect current state when the turn begins so
    // an older successful save cannot delete a newer edit's recovery record.
    this.persistence = this.persistence
      .then(async () => {
        if (this.dirty) {
          const draft = this.state.draft;
          // Blob is immutable and IndexedDB performs its own structured clone.
          // Copy mutable containers without depending on cloning browser File in
          // a second runtime (or duplicating large image bytes before the write).
          await this.storage.put({
            ...draft,
            fields: { ...draft.fields },
            images: draft.images.map((image) => ({ ...image })),
            pending: draft.pending ? { ...draft.pending, fields: { ...draft.pending.fields } } : undefined,
          });
          this.durableDraft = draft;
        } else await this.storage.remove(this.state.draft.key);
        this.emit({ storageError: "" });
      })
      .catch(() => this.emit({ storageError: "本地恢复不可用，请保持页面打开并确认服务器保存，或导出本机内容。" }));
    return this.persistence;
  }
  private clearTimers(): void {
    clearTimeout(this.debounce);
    clearTimeout(this.maximum);
    this.debounce = undefined;
    this.maximum = undefined;
  }
  edit(fields: JournalFields): void {
    if (this.stopped || this.api.identity.frozen) return;
    const draft = { ...this.state.draft, fields, modifiedAt: Date.now() };
    this.emit({
      draft,
      status: this.state.status === "conflict" || (this.state.status === "error" && !!draft.pending) ? this.state.status : "dirty",
    });
    void this.persist();
    this.schedule();
  }
  addImages(files: File[]): string {
    const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    if (files.some((file) => !allowed.has(file.type) || file.size > 20 * 1024 * 1024)) {
      throw new JournalError("请选择 JPEG、PNG、WebP 或 GIF，每张不超过 20 MiB。", "invalid");
    }
    if (
      attachmentUids(this.state.draft.fields.content).length + this.state.draft.images.filter((i) => !i.uploaded).length + files.length >
      50
    ) {
      throw new JournalError("每篇最多 50 张图片。", "invalid");
    }
    const images = files.map((file) => ({
      uid: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      name: file.name,
      blob: file,
      uploaded: false,
    }));
    this.emit({ draft: { ...this.state.draft, images: [...this.state.draft.images, ...images] } });
    void this.persist();
    return images.map((image) => `![${image.name.replace(/[[\]\\]/g, "_")}](journal-pending:${image.uid})`).join("\n\n");
  }
  schedule(): void {
    if (this.stopped || ["paused", "conflict", "error"].includes(this.state.status)) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      void this.flush();
    }, 1000);
    this.maximum ??= setTimeout(() => {
      void this.flush();
    }, 15000);
  }
  async flush(checkpoint = false): Promise<boolean> {
    this.checkpoint ||= checkpoint;
    this.clearTimers();
    if (this.stopped || this.api.identity.frozen || this.state.status === "conflict") return false;
    if (this.inFlight) {
      const success = await this.inFlight;
      return success && this.dirty ? this.flush(checkpoint) : success;
    }
    this.inFlight = this.save();
    let success = false;
    try {
      success = await this.inFlight;
    } finally {
      this.inFlight = undefined;
      if (success && this.dirty && !["conflict", "error", "paused"].includes(this.state.status)) this.schedule();
    }
    return success && checkpoint && this.dirty ? this.flush(checkpoint) : success;
  }
  private async save(): Promise<boolean> {
    try {
      await this.ready;
      if (this.stopped) return false;
      this.api.identity.assert();
      this.retryNetwork = false;
      if (!this.state.draft.pending) {
        // Keep the Blob until a body version referencing it is confirmed.
        while (true) {
          const image = this.state.draft.images.find(
            (candidate) => !candidate.uploaded && this.state.draft.fields.content.includes(`journal-pending:${candidate.uid}`),
          );
          if (!image) break;
          this.emit({ status: "uploading", error: "" });
          await this.persist();
          if (this.stopped) return false;
          await this.api.upload(this.state.draft, image);
          if (this.stopped) return false;
          this.api.identity.assert();
          const draft = this.state.draft;
          this.emit({
            draft: {
              ...draft,
              fields: {
                ...draft.fields,
                content: draft.fields.content.replaceAll(`journal-pending:${image.uid}`, `journal-attachment:${image.uid}`),
              },
              images: draft.images.map((item) => (item.uid === image.uid ? { ...item, uploaded: true } : item)),
            },
          });
          await this.persist();
        }
        const draft = this.state.draft;
        if (draft.fields.content.includes("journal-pending:"))
          throw new JournalError("还有未完成的图片引用，请恢复本地图片或重新选择图片。", "invalid");
        if (!draft.exists && !draft.fields.content.trim()) {
          this.emit({ status: "dirty" });
          await this.persist();
          return false;
        }
        const checkpointOnly = fingerprint(draft.fields) === draft.savedFingerprint;
        if (checkpointOnly && !(this.checkpoint && draft.exists)) {
          this.checkpoint = false;
          this.emit({
            draft: { ...draft, images: draft.images.filter((image) => draft.fields.content.includes(image.uid)) },
            status: "saved",
            error: "",
          });
          await this.persist();
          return true;
        }
        this.emit({
          draft: {
            ...draft,
            pending: {
              requestId: crypto.randomUUID(),
              fields: { ...draft.fields },
              expectedVersion: draft.version,
              create: !draft.exists,
              checkpoint: this.checkpoint,
              checkpointOnly,
            },
          },
        });
        this.checkpoint = false;
      }
      this.emit({ status: "saving", error: "" });
      await this.persist();
      const { draft } = this.state;
      const pending = draft.pending!;
      if (this.stopped) return false;
      const result = await this.api.save(draft, pending);
      this.api.identity.assert();
      if (result.trashed || result.purged) throw new JournalError("此记录已被移入回收站或永久删除。请另存未提交内容。", "conflict");
      const current = this.state.draft;
      const savedFingerprint = fingerprint(pending.fields);
      const confirmedImages = new Set(attachmentUids(pending.fields.content));
      this.emit({
        draft: {
          ...current,
          exists: true,
          version: String(result.version),
          pending: undefined,
          conflictReason: undefined,
          savedFingerprint,
          images: current.images.filter((image) => !confirmedImages.has(image.uid) && current.fields.content.includes(image.uid)),
        },
        status: fingerprint(current.fields) === savedFingerprint ? "saved" : "dirty",
        error: "",
      });
      await this.persist();
      // Each reload forks the pending snapshot. A confirmed save covers
      // its unchanged ancestors too. Stop at any missing or changed record.
      let source = draft.source;
      while (source) {
        source = await this.storage.removeIfUnchanged?.(source.key, source.signature, draft);
      }
      return true;
    } catch (error) {
      const kind = error instanceof JournalError ? error.kind : "network";
      this.retryNetwork = kind === "network";
      this.emit({
        ...(kind === "invalid" || kind === "conflict"
          ? {
              draft: {
                ...this.state.draft,
                pending: undefined,
                conflictReason: kind === "conflict" ? (error instanceof Error ? error.message : "服务器版本已变化") : undefined,
              },
            }
          : {}),
        status: kind === "identity" ? "paused" : kind === "conflict" ? "conflict" : "error",
        error: error instanceof Error ? error.message : "保存未确认，本机内容已保留。请重试。",
      });
      await this.persist();
      return false;
    }
  }
  rebase(version: string): void {
    this.emit({
      draft: { ...this.state.draft, exists: true, version, pending: undefined, conflictReason: undefined },
      status: "dirty",
      error: "",
    });
    void this.persist();
  }
  conflict(message: string): void {
    this.clearTimers();
    this.emit({ draft: { ...this.state.draft, pending: undefined, conflictReason: message }, status: "conflict", error: message });
    void this.persist();
  }
  pause(): void {
    this.clearTimers();
    this.emit({ status: "paused", error: "登录身份已变化，已暂停写入并保留原账号本机内容。" });
    void this.persist();
  }
  async discard(): Promise<void> {
    if (this.state.draft.pending && this.state.status !== "conflict") throw new JournalError("先核对结果未知的保存请求，再放弃本机内容。");
    this.stopped = true;
    this.clearTimers();
    await this.inFlight;
    this.emit({ draft: { ...this.state.draft, pending: undefined, images: [], savedFingerprint: fingerprint(this.state.draft.fields) } });
    await this.persistence;
    await this.storage.remove(this.state.draft.key);
    const source = this.state.draft.source;
    if (source) await this.storage.removeIfUnchanged?.(source.key, source.signature, this.state.draft);
  }
  async persistNow(): Promise<void> {
    await this.persist();
  }
  dispose(persist = true): void {
    this.stopped = true;
    this.clearTimers();
    this.unsubscribe();
    if (persist) void this.persist();
  }
}

export async function copyJournalDraft(source: JournalDraft, api: JournalAPI): Promise<JournalDraft> {
  const draft = newJournalDraft(source.owner, source.fields.entryDate);
  draft.fields = { ...source.fields };
  const uids = new Set([...attachmentUids(source.fields.content), ...source.images.map((image) => image.uid)]);
  for (const uid of uids) {
    if (!draft.fields.content.includes(uid)) continue;
    const local = source.images.find((image) => image.uid === uid);
    const blob = local?.blob ?? (await api.image(uid));
    const newUID = crypto.randomUUID();
    draft.images.push({
      uid: newUID,
      requestId: crypto.randomUUID(),
      name: local?.name ?? `${uid}.${blob.type.split("/")[1] || "png"}`,
      blob,
      uploaded: false,
    });
    draft.fields.content = draft.fields.content
      .replaceAll(`journal-attachment:${uid}`, `journal-pending:${newUID}`)
      .replaceAll(`journal-pending:${uid}`, `journal-pending:${newUID}`);
  }
  return draft;
}
