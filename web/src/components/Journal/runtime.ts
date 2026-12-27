import { JournalAPI } from "./api";
import { journalDrafts } from "./drafts";
import { JOURNAL_TOKEN_KEY, JournalError, JournalIdentity, storedJournalOwner, tokenSubject } from "./identity";
import { type DraftStorage, JournalSaveQueue } from "./save-queue";
import { type JournalDraft, recoverySignature } from "./types";

interface RecoveryStorage extends DraftStorage {
  list(owner: string): Promise<JournalDraft[]>;
  get(key: string): Promise<JournalDraft | undefined>;
}
interface ManagedQueue {
  queue: JournalSaveQueue;
  api: JournalAPI;
  locks: (() => void)[];
  unsubscribe: () => void;
}

// Locks protect individual recovery records. Independent editors still use CAS.
async function claimDraft(key: string): Promise<(() => void) | undefined> {
  if (!navigator.locks) return undefined;
  return new Promise((resolve) => {
    void navigator.locks
      .request(`memos-journal:${key}`, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(undefined);
          return;
        }
        return new Promise<void>((release) => resolve(release));
      })
      .catch(() => resolve(undefined));
  });
}
export class JournalSyncRuntime {
  private records = new Set<ManagedQueue>();
  private recovering = new Set<string>();
  private frozenOwners = new Set<string>();
  private onSaved?: (owner: string) => void;
  constructor(private storage: RecoveryStorage = journalDrafts) {}
  find(owner: string, uid: string): JournalSaveQueue | undefined {
    return [...this.records].find(
      (r) =>
        r.queue.active && !r.api.identity.frozen && r.queue.dirty && r.api.identity.owner === owner && r.queue.snapshot().draft.uid === uid,
    )?.queue;
  }
  findDraft(owner: string, draftId: string): JournalSaveQueue | undefined {
    return [...this.records].find(
      ({ queue, api }) =>
        queue.active &&
        !api.identity.frozen &&
        api.identity.owner === owner &&
        (queue.snapshot().draft.draftId === draftId || queue.snapshot().draft.source?.key.endsWith(`|${draftId}`)),
    )?.queue;
  }
  get canLeave(): boolean {
    return [...this.records].every(({ queue }) => queue.canLeave);
  }
  async persistAll(): Promise<void> {
    await Promise.all([...this.records].map(({ queue }) => queue.persistNow()));
  }
  acquire(draft: JournalDraft, api: JournalAPI): JournalSaveQueue {
    const existing = [...this.records].find(
      ({ queue, api: currentAPI }) =>
        queue.active &&
        !currentAPI.identity.frozen &&
        currentAPI.identity.owner === draft.owner &&
        (queue.snapshot().draft.key === draft.key || queue.snapshot().draft.source?.key === draft.key),
    )?.queue;
    if (existing) return existing;
    const previous = [...this.records].find(
      ({ queue, api: previousAPI }) =>
        previousAPI.identity.frozen &&
        previousAPI.identity.owner === draft.owner &&
        (queue.snapshot().draft.key === draft.key || queue.snapshot().draft.source?.key === draft.key),
    );
    if (previous) draft = previous.queue.snapshot().draft;
    const handoff = previous?.queue.persistNow() ?? Promise.resolve();
    const queue = new JournalSaveQueue(draft, api, this.storage, handoff);
    const record: ManagedQueue = { queue, api, locks: [], unsubscribe: () => {} };
    let version = queue.snapshot().draft.version;
    record.unsubscribe = queue.subscribe(() => {
      const next = queue.snapshot().draft.version;
      if (next !== version) {
        version = next;
        this.onSaved?.(draft.owner);
      }
    });
    this.records.add(record);
    // Request ownership before IndexedDB exposes this queue to other tabs.
    for (const key of new Set([draft.key, queue.snapshot().draft.key])) {
      void claimDraft(key).then((release) => {
        if (release) {
          if (this.records.has(record)) record.locks.push(release);
          else release();
        }
      });
    }
    void queue.persistNow().then(async () => {
      if (!previous) return;
      await handoff;
      if (!queue.canLeave || !previous.queue.canLeave || !this.records.has(record)) return;
      // Transfer ownership only after both complete snapshots are durable. This
      // closes the gap in which another tab could recover the old source.
      record.locks.push(...previous.locks.splice(0));
      previous.unsubscribe();
      previous.queue.dispose(false);
      this.records.delete(previous);
    });
    queue.schedule();
    return queue;
  }
  release(queue: JournalSaveQueue): void {
    void queue.persistNow();
  }
  async discard(draft: JournalDraft): Promise<void> {
    const matches = [...this.records].filter(
      ({ queue, api }) =>
        api.identity.owner === draft.owner &&
        (queue.snapshot().draft.key === draft.key || queue.snapshot().draft.source?.key === draft.key),
    );
    if (matches.length === 0) {
      const release = await claimDraft(draft.key);
      if (!release) {
        throw new JournalError(
          navigator.locks
            ? "这条记录正在其他页面编辑，请关闭那个页面后重试。"
            : "浏览器无法确认其他页面的编辑状态，请打开这条记录后再移除。",
          "invalid",
        );
      }
      try {
        const current = await this.storage.get(draft.key);
        if (!current) return;
        if (recoverySignature(current) !== recoverySignature(draft)) {
          throw new JournalError("这条记录刚刚有新修改，请刷新列表后重新检查。", "conflict");
        }
        if (this.storage.removeIfUnchanged) await this.storage.removeIfUnchanged(draft.key, recoverySignature(draft), draft);
        else await this.storage.remove(draft.key);
        return;
      } finally {
        release();
      }
    }
    // A source key identifies a related queue, never permission to delete
    // its successor. Only the exact snapshot shown to the user can be dropped.
    const [record] = matches;
    const current = record.queue.snapshot().draft;
    if (matches.length !== 1 || current.key !== draft.key || recoverySignature(current) !== recoverySignature(draft)) {
      throw new JournalError("这条记录刚刚有新修改，请刷新列表后重新检查。", "conflict");
    }
    await record.queue.discard();
    record.unsubscribe();
    for (const release of record.locks) release();
    this.records.delete(record);
  }
  checkIdentity(owner = storedJournalOwner()): void {
    for (const recoveringOwner of this.recovering) {
      if (recoveringOwner !== owner) this.frozenOwners.add(recoveringOwner);
    }
    for (const record of this.records) {
      if (record.api.identity.owner !== owner) {
        this.frozenOwners.add(record.api.identity.owner);
        record.api.identity.freeze();
      }
    }
  }
  async recover(owner: string): Promise<void> {
    if (!navigator.locks || this.recovering.has(owner) || this.frozenOwners.has(owner) || storedJournalOwner() !== owner) return;
    this.recovering.add(owner);
    try {
      for (const source of await this.storage.list(owner)) {
        if (this.find(owner, source.uid) || source.conflictReason) continue;
        const release = await claimDraft(source.key);
        if (!release) continue;
        try {
          const current = await this.storage.get(source.key);
          if (!current || recoverySignature(current) !== recoverySignature(source) || this.find(owner, source.uid)) continue;
          if (storedJournalOwner() !== owner || this.frozenOwners.has(owner)) return;
          const queue = this.acquire(current, new JournalAPI(new JournalIdentity(owner)));
          const record = [...this.records].find((candidate) => candidate.queue === queue)!;
          record.locks.push(release);
          void queue.flush();
        } finally {
          if (![...this.records].some((record) => record.locks.includes(release))) release();
        }
      }
    } catch {
      /* Keep recovery records intact if storage is unavailable. */
    } finally {
      this.recovering.delete(owner);
    }
  }
  retry(): void {
    this.checkIdentity();
    for (const { queue } of this.records) if (queue.canRetry) void queue.flush();
  }
  start(onSaved: (owner: string) => void): () => void {
    this.onSaved = onSaved;
    const check = () => this.checkIdentity();
    const storage = (event: StorageEvent) => {
      if (event.key === JOURNAL_TOKEN_KEY || event.key === null) check();
    };
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel("memos_token_sync");
      channel.onmessage = (event: MessageEvent<{ token?: string }>) => this.checkIdentity(tokenSubject(event.data?.token ?? null));
    } catch {
      /* Polling and storage events remain available. */
    }
    const identityTimer = setInterval(check, 500);
    const retryTimer = setInterval(() => this.retry(), 15000);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!this.canLeave) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", check);
    window.addEventListener("online", this.online);
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      clearInterval(identityTimer);
      clearInterval(retryTimer);
      channel?.close();
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", this.online);
      document.removeEventListener("visibilitychange", check);
      this.onSaved = undefined;
    };
  }
  private online = () => this.retry();
  dispose(): void {
    for (const record of this.records) {
      record.unsubscribe();
      record.queue.dispose();
      for (const release of record.locks) release();
    }
    this.records.clear();
  }
}
export const journalSync = new JournalSyncRuntime();
