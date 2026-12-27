import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JournalAPI } from "@/components/Journal/api";
import { JournalError, JournalIdentity } from "@/components/Journal/identity";
import { JournalSyncRuntime } from "@/components/Journal/runtime";
import { forkJournalDraft, type JournalDraft, newJournalDraft, recoverySignature } from "@/components/Journal/types";

const runtimes: JournalSyncRuntime[] = [];
const tick = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
function fixture() {
  const data = new Map<string, JournalDraft>();
  const storage = {
    put: vi.fn(async (draft: JournalDraft) => {
      data.set(draft.key, draft);
    }),
    remove: vi.fn(async (key: string) => {
      data.delete(key);
    }),
    removeIfUnchanged: vi.fn(async (key: string, signature: string, entry: Pick<JournalDraft, "owner" | "uid">) => {
      const current = data.get(key);
      if (current?.owner !== entry.owner || current.uid !== entry.uid || recoverySignature(current) !== signature) return;
      data.delete(key);
      return current.source;
    }),
    list: vi.fn(async (owner: string) => [...data.values()].filter((draft) => draft.owner === owner)),
    get: vi.fn(async (key: string) => data.get(key)),
  };
  const runtime = new JournalSyncRuntime(storage);
  runtimes.push(runtime);
  return { runtime, storage, data };
}
function locks() {
  const held = new Set<string>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: vi.fn(async (name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          await callback({});
        } finally {
          held.delete(name);
        }
      }),
    },
  });
  return held;
}
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem("memos_access_token", `a.${btoa(JSON.stringify({ sub: "17" }))}.b`);
  vi.spyOn(JournalAPI.prototype, "save").mockImplementation(async (draft, pending) => ({
    uid: draft.uid,
    version: String(Number(pending.expectedVersion) + 1),
  }));
  locks();
});
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});
describe("app lifetime record sync", () => {
  it("continues after detach and reuses unsaved edits on return", async () => {
    const { runtime } = fixture();
    const api = new JournalAPI(new JournalIdentity("17"));
    const draft = newJournalDraft("17", "2026-09-07");
    const queue = runtime.acquire(draft, api);
    queue.edit({ ...draft.fields, content: "离开后保存" });
    runtime.release(queue);
    expect(runtime.acquire(draft, api)).toBe(queue);
    await vi.advanceTimersByTimeAsync(1100);
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(queue.dirty).toBe(false);
    expect(runtime.find("17", draft.uid)).toBeUndefined();
  });
  it("does not claim newest text or blobs durable before their transaction finishes", async () => {
    const { runtime, storage } = fixture();
    let finish!: () => void;
    storage.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const draft = newJournalDraft("17", "2026-09-07");
    const queue = runtime.acquire(draft, new JournalAPI(new JournalIdentity("17")));
    queue.edit({ ...draft.fields, content: "A" });
    await tick();
    expect(queue.canLeave).toBe(false);
    const marker = queue.addImages([new File(["bytes"], "photo.png", { type: "image/png" })]);
    queue.edit({ ...draft.fields, content: `B ${marker}` });
    expect(queue.canLeave).toBe(false);
    finish();
    await queue.persistNow();
    expect(queue.canLeave).toBe(true);
    expect(storage.put.mock.lastCall?.[0].images[0].blob.size).toBe(5);
    storage.put.mockRejectedValue(new Error("quota"));
    queue.edit({ ...queue.snapshot().draft.fields, content: "C" });
    await queue.persistNow();
    expect(queue.canLeave).toBe(false);
  });
  it("recovers stored edits exclusively and skips drafts owned by an active tab", async () => {
    const { runtime, data } = fixture();
    const held = locks();
    const blocked = newJournalDraft("17", "2026-09-07");
    blocked.fields.content = "other tab";
    data.set(blocked.key, blocked);
    held.add(`memos-journal:${blocked.key}`);
    const recovered = newJournalDraft("17", "2026-09-07");
    recovered.fields.content = "recover me";
    data.set(recovered.key, recovered);
    await runtime.recover("17");
    await tick();
    expect(JournalAPI.prototype.save).toHaveBeenCalledTimes(1);
    expect(vi.mocked(JournalAPI.prototype.save).mock.calls[0][0].uid).toBe(recovered.uid);
    expect(runtime.findDraft("17", recovered.draftId)).toBeDefined();
    expect(held.has(`memos-journal:${recovered.key}`)).toBe(true);
  });
  it("skips automatic recovery without Web Locks", async () => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    const { runtime, storage } = fixture();
    await runtime.recover("17");
    expect(storage.list).not.toHaveBeenCalled();
  });
  it("freezes detached queues on logout and never unfreezes after the same owner returns", async () => {
    const { runtime } = fixture();
    const api = new JournalAPI(new JournalIdentity("17"));
    const draft = newJournalDraft("17", "2026-09-07");
    const queue = runtime.acquire(draft, api);
    queue.edit({ ...draft.fields, content: "private" });
    runtime.release(queue);
    runtime.checkIdentity(null);
    runtime.checkIdentity("17");
    await runtime.recover("17");
    await vi.advanceTimersByTimeAsync(2000);
    expect(queue.snapshot().status).toBe("paused");
    expect(api.save).not.toHaveBeenCalled();
  });
  it("retries network errors but not invalid requests", async () => {
    const { runtime } = fixture();
    const api = new JournalAPI(new JournalIdentity("17"));
    const draft = newJournalDraft("17", "2026-09-07");
    const queue = runtime.acquire(draft, api);
    queue.edit({ ...draft.fields, content: "retry" });
    vi.mocked(api.save).mockRejectedValueOnce(new JournalError("offline", "network"));
    await queue.flush();
    runtime.retry();
    await tick();
    expect(api.save).toHaveBeenCalledTimes(2);
    queue.edit({ ...draft.fields, content: "invalid" });
    vi.mocked(api.save).mockRejectedValueOnce(new JournalError("invalid", "invalid"));
    await queue.flush();
    runtime.retry();
    await tick();
    expect(api.save).toHaveBeenCalledTimes(3);
  });
  it("allows explicit recovery with a fresh identity while keeping the old queue frozen", async () => {
    const { runtime } = fixture();
    const draft = newJournalDraft("17", "2026-09-07");
    const oldAPI = new JournalAPI(new JournalIdentity("17"));
    const old = runtime.acquire(draft, oldAPI);
    old.edit({ ...draft.fields, content: "pending before logout" });
    vi.mocked(oldAPI.save).mockRejectedValueOnce(new JournalError("offline", "network"));
    await old.flush();
    const requestId = old.snapshot().draft.pending?.requestId;
    runtime.checkIdentity(null);
    expect(runtime.find("17", draft.uid)).toBeUndefined();
    expect(runtime.findDraft("17", draft.draftId)).toBeUndefined();
    const resumed = runtime.acquire(old.snapshot().draft, new JournalAPI(new JournalIdentity("17")));
    expect(resumed).not.toBe(old);
    await resumed.flush();
    await tick();
    expect(vi.mocked(oldAPI.save).mock.lastCall?.[1].requestId).toBe(requestId);
    expect(oldAPI.identity.frozen).toBe(true);
    expect(resumed.dirty).toBe(false);
  });
  it("discard waits for an uploading queue and prevents any later body save", async () => {
    const { runtime, data } = fixture();
    const draft = newJournalDraft("17", "2026-09-07");
    const api = new JournalAPI(new JournalIdentity("17"));
    let finish!: () => void;
    vi.spyOn(api, "upload").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const queue = runtime.acquire(draft, api);
    const marker = queue.addImages([new File(["image"], "photo.png", { type: "image/png" })]);
    queue.edit({ ...draft.fields, content: marker });
    const saving = queue.flush();
    await tick();
    const discarding = runtime.discard(queue.snapshot().draft);
    finish();
    await discarding;
    await saving;
    await vi.advanceTimersByTimeAsync(16000);
    expect(api.save).not.toHaveBeenCalled();
    expect(runtime.findDraft("17", draft.draftId)).toBeUndefined();
    expect(data.size).toBe(0);
  });
  it("discard removes the exact independent draft without stopping another entry", async () => {
    const { runtime } = fixture();
    const api = new JournalAPI(new JournalIdentity("17"));
    const a = runtime.acquire(newJournalDraft("17", "2026-09-07"), api);
    const b = runtime.acquire(newJournalDraft("17", "2026-09-07"), api);
    a.edit({ ...a.snapshot().draft.fields, content: "remove" });
    b.edit({ ...b.snapshot().draft.fields, content: "keep" });
    await runtime.discard(a.snapshot().draft);
    await vi.advanceTimersByTimeAsync(1100);
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.save).mock.calls[0][1].fields.content).toBe("keep");
  });
  it("rejects deleting an empty source or stale active snapshot after edits", async () => {
    const { runtime, data } = fixture();
    const source = newJournalDraft("17", "2026-09-07");
    data.set(source.key, source);
    const queue = runtime.acquire(source, new JournalAPI(new JournalIdentity("17")));
    queue.edit({ ...source.fields, title: "第一版标题" });
    const stale = queue.snapshot().draft;
    queue.edit({ ...stale.fields, title: "新的标题" });
    await queue.persistNow();
    await expect(runtime.discard(source)).rejects.toMatchObject({ kind: "conflict" });
    await expect(runtime.discard(stale)).rejects.toMatchObject({ kind: "conflict" });
    expect(queue.active).toBe(true);
    expect(data.get(stale.key)?.fields.title).toBe("新的标题");
    expect(data.has(source.key)).toBe(true);
    await runtime.discard(queue.snapshot().draft);
    expect(data.size).toBe(0);
  });
  it.each([false, true])("cleans only unchanged ancestors after recovery (newer source: %s)", async (changed) => {
    const { runtime, data } = fixture();
    const source = newJournalDraft("17", "2026-09-07");
    const edited = forkJournalDraft(source);
    edited.fields.content = "断网后编辑";
    data.set(edited.key, edited);
    data.set(source.key, changed ? { ...source, fields: { ...source.fields, title: "另一个页面的新内容" } } : source);
    const queue = runtime.acquire(edited, new JournalAPI(new JournalIdentity("17")));
    expect(await queue.flush()).toBe(true);
    expect(data.has(edited.key)).toBe(false);
    expect(data.has(source.key)).toBe(changed);
  });
  it("does not discard a recovery copy still being edited by another tab", async () => {
    const { runtime, data, storage } = fixture();
    const held = locks();
    const draft = newJournalDraft("17", "2026-09-07");
    draft.fields.content = "other tab active";
    data.set(draft.key, draft);
    held.add(`memos-journal:${draft.key}`);
    await expect(runtime.discard(draft)).rejects.toThrow("其他页面编辑");
    expect(storage.remove).not.toHaveBeenCalled();
    expect(data.has(draft.key)).toBe(true);
  });
  it("checks recovery contents under the lock before deleting an unowned draft", async () => {
    const { runtime, data } = fixture();
    const draft = newJournalDraft("17", "2026-09-07");
    const updated = { ...draft, fields: { ...draft.fields, content: "newer content" } };
    data.set(draft.key, updated);
    await expect(runtime.discard(draft)).rejects.toThrow("新修改");
    expect(data.get(draft.key)).toBe(updated);
    await runtime.discard(updated);
    expect(data.has(draft.key)).toBe(false);
  });
});
