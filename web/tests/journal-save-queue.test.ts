import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JournalAPI } from "@/components/Journal/api";
import { JournalError, JournalIdentity } from "@/components/Journal/identity";
import { type DraftStorage, JournalSaveQueue } from "@/components/Journal/save-queue";
import { type JournalDraft, type JournalMutationResult, type JournalPendingSave, newJournalDraft } from "@/components/Journal/types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const queues: JournalSaveQueue[] = [];

function fixture(existing = false) {
  const stored = new Map<string, JournalDraft>();
  const storage: DraftStorage = {
    put: vi.fn(async (draft) => {
      stored.set(draft.key, draft);
    }),
    remove: vi.fn(async (key) => {
      stored.delete(key);
    }),
  };
  const save = vi.fn<(draft: JournalDraft, pending: JournalPendingSave) => Promise<JournalMutationResult>>();
  save.mockImplementation(async (draft, pending) => ({ uid: draft.uid, version: String(BigInt(pending.expectedVersion) + 1n) }));
  const identity = new JournalIdentity("17");
  const api = { identity, save, action: vi.fn(), upload: vi.fn().mockResolvedValue(undefined) } as unknown as JournalAPI;
  const draft = newJournalDraft("17", "2026-09-07");
  if (existing) {
    draft.exists = true;
    draft.version = "5";
  }
  const queue = new JournalSaveQueue(draft, api, storage);
  queues.push(queue);
  return { queue, api, save, stored, storage, identity };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem("memos_access_token", `a.${btoa(JSON.stringify({ sub: "17" }))}.b`);
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.dispose();
  vi.useRealTimers();
  localStorage.clear();
});

describe("Journal saving and recovery", () => {
  it("never creates an empty entry, including an optional title alone", async () => {
    const { queue, save, stored } = fixture();
    queue.edit({ ...queue.snapshot().draft.fields, title: "只有标题" });
    await vi.advanceTimersByTimeAsync(16000);
    expect(save).not.toHaveBeenCalled();
    expect(stored.size).toBe(1);
  });
  it("keeps B dirty and recoverable when in-flight A is acknowledged, with at most one write", async () => {
    const { queue, save, stored } = fixture();
    const a = deferred<JournalMutationResult>();
    save.mockReturnValueOnce(a.promise);
    queue.edit({ ...queue.snapshot().draft.fields, content: "A" });
    const first = queue.flush();
    await tick();
    const id = queue.snapshot().draft.uid;
    queue.edit({ ...queue.snapshot().draft.fields, content: "B" });
    await vi.advanceTimersByTimeAsync(15000);
    expect(save).toHaveBeenCalledTimes(1);
    a.resolve({ uid: id, version: "1" });
    await first;
    await tick();
    expect(queue.snapshot().draft.fields.content).toBe("B");
    // A queued timer may immediately drain B after A. Either it is durable or
    // it has been acknowledged as version 2, never silently marked saved as A.
    if (queue.snapshot().draft.version === "1") expect([...stored.values()][0].fields.content).toBe("B");
    else expect(save.mock.calls[1][1].fields.content).toBe("B");
    await queue.flush();
    expect(queue.dirty).toBe(false);
    expect(save.mock.calls[1][1].expectedVersion).toBe("1");
    expect(stored.size).toBe(0);
  });
  it("reuses a create request after a lost acknowledgement even when text changes", async () => {
    const { queue, save } = fixture();
    save.mockRejectedValueOnce(new TypeError("network lost"));
    queue.edit({ ...queue.snapshot().draft.fields, content: "before" });
    expect(await queue.flush()).toBe(false);
    const pending = structuredClone(queue.snapshot().draft.pending);
    queue.edit({ ...queue.snapshot().draft.fields, content: "after" });
    await queue.flush();
    expect(save.mock.calls[1][1]).toEqual(pending);
    expect(queue.snapshot().draft.fields.content).toBe("after");
    expect(queue.dirty).toBe(true);
    await queue.flush();
    expect(save.mock.calls[2][1].create).toBe(false);
    expect(save.mock.calls[2][1].requestId).not.toBe(pending?.requestId);
  });
  it("does not retry conflicts automatically or change their base version", async () => {
    const { queue, save } = fixture(true);
    save.mockRejectedValueOnce(new JournalError("changed", "conflict"));
    queue.edit({ ...queue.snapshot().draft.fields, content: "local" });
    await queue.flush();
    await vi.advanceTimersByTimeAsync(60000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().status).toBe("conflict");
    expect(queue.snapshot().draft.version).toBe("5");
    expect(queue.snapshot().draft.pending).toBeUndefined();
    expect(queue.snapshot().draft.conflictReason).toBe("changed");
    queue.rebase("6");
    await queue.flush();
    expect(save.mock.calls[1][1].expectedVersion).toBe("6");
  });
  it("persists manual checkpoint requests and adopts their new version", async () => {
    const { queue, save } = fixture(true);
    save.mockRejectedValueOnce(new TypeError("unknown outcome"));
    await queue.flush(true);
    const request = queue.snapshot().draft.pending;
    expect(request?.checkpointOnly).toBe(true);
    await queue.flush(true);
    expect(save.mock.calls[1][1].requestId).toBe(request?.requestId);
    expect(queue.snapshot().draft.version).toBe("6");
    queue.edit({ ...queue.snapshot().draft.fields, content: "new text" });
    await queue.flush();
    expect(save.mock.calls[2][1].expectedVersion).toBe("6");
  });
  it("retains image Blob while upload is pending and clears it only after body acknowledgement", async () => {
    const { queue, api, save, stored } = fixture();
    const upload = deferred<void>();
    const ack = deferred<JournalMutationResult>();
    vi.mocked(api.upload).mockReturnValueOnce(upload.promise);
    save.mockReturnValueOnce(ack.promise);
    const markdown = queue.addImages([new File(["image"], "test.png", { type: "image/png" })]);
    queue.edit({ ...queue.snapshot().draft.fields, content: markdown });
    const result = queue.flush();
    await tick();
    expect(queue.snapshot().status).toBe("uploading");
    expect([...stored.values()][0].images[0].blob.size).toBe(5);
    expect(save).not.toHaveBeenCalled();
    upload.resolve();
    await tick();
    expect(queue.snapshot().draft.images).toHaveLength(1);
    expect(save.mock.calls[0][1].fields.content).toContain("journal-attachment:");
    expect(save.mock.calls[0][1].fields.content).not.toContain("journal-pending:");
    ack.resolve({ uid: queue.snapshot().draft.uid, version: "1" });
    await result;
    expect(queue.snapshot().draft.images).toHaveLength(0);
    expect(stored.size).toBe(0);
  });
  it("shows unavailable local recovery instead of swallowing storage failures", async () => {
    const { queue, storage } = fixture();
    vi.mocked(storage.put).mockRejectedValue(new Error("quota"));
    queue.edit({ ...queue.snapshot().draft.fields, content: "keep this" });
    await tick();
    expect(queue.snapshot().storageError).toContain("本地恢复不可用");
  });
  it("freezes an old owner's writes after token deletion, even if cached auth remains", async () => {
    const { queue, save, identity } = fixture();
    queue.edit({ ...queue.snapshot().draft.fields, content: "private" });
    localStorage.removeItem("memos_access_token");
    await queue.flush();
    expect(identity.frozen).toBe(true);
    expect(save).not.toHaveBeenCalled();
    localStorage.setItem("memos_access_token", `a.${btoa(JSON.stringify({ sub: "17" }))}.b`);
    expect(await queue.flush()).toBe(false);
  });
  it("explicit save drains edits made during its first acknowledgement", async () => {
    const { queue, save } = fixture();
    const a = deferred<JournalMutationResult>();
    save.mockReturnValueOnce(a.promise);
    queue.edit({ ...queue.snapshot().draft.fields, content: "A" });
    const flush = queue.flush(true);
    await tick();
    queue.edit({ ...queue.snapshot().draft.fields, content: "B" });
    a.resolve({ uid: queue.snapshot().draft.uid, version: "1" });
    expect(await flush).toBe(true);
    expect(queue.dirty).toBe(false);
    expect(save.mock.calls[1][1].fields.content).toBe("B");
  });
  it("waits for image B inserted while image A uploads before sending the body", async () => {
    const { queue, api, save } = fixture();
    const a = deferred<void>();
    const b = deferred<void>();
    vi.mocked(api.upload).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    queue.edit({ ...queue.snapshot().draft.fields, content: queue.addImages([new File(["A"], "a.png", { type: "image/png" })]) });
    const saving = queue.flush();
    await tick();
    const second = queue.addImages([new File(["B"], "b.png", { type: "image/png" })]);
    queue.edit({ ...queue.snapshot().draft.fields, content: `${queue.snapshot().draft.fields.content}\n${second}` });
    a.resolve();
    await tick();
    expect(api.upload).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    b.resolve();
    await saving;
    expect(save.mock.calls[0][1].fields.content).not.toContain("journal-pending:");
    expect(save.mock.calls[0][1].fields.content.match(/journal-attachment:/g)).toHaveLength(2);
    expect(queue.dirty).toBe(false);
  });
  it("lets corrected input replace a definitely rejected invalid request", async () => {
    const { queue, save } = fixture();
    save.mockRejectedValueOnce(new JournalError("invalid date", "invalid"));
    queue.edit({ entryDate: "", title: "", content: "keep" });
    await queue.flush();
    const rejected = save.mock.calls[0][1];
    expect(queue.snapshot().draft.pending).toBeUndefined();
    queue.edit({ ...queue.snapshot().draft.fields, entryDate: "2026-09-07" });
    await queue.flush();
    expect(save.mock.calls[1][1].requestId).not.toBe(rejected.requestId);
    expect(save.mock.calls[1][1].fields.content).toBe("keep");
    expect(queue.dirty).toBe(false);
  });
  it("keeps two editors' drafts separate when one saves the same entry", async () => {
    const { api, storage, stored } = fixture(true);
    const entry = newJournalDraft("17", "2026-09-07");
    entry.exists = true;
    entry.version = "5";
    const a = new JournalSaveQueue(entry, api, storage);
    const b = new JournalSaveQueue(entry, api, storage);
    queues.push(a, b);
    a.edit({ ...entry.fields, content: "A" });
    b.edit({ ...entry.fields, content: "B" });
    await a.persistNow();
    await b.persistNow();
    expect(a.snapshot().draft.key).not.toBe(b.snapshot().draft.key);
    expect(stored.size).toBe(2);
    await a.flush();
    expect(stored.size).toBe(1);
    expect([...stored.values()][0].fields.content).toBe("B");
    expect([...stored.values()][0].key).toBe(b.snapshot().draft.key);
  });
  it("tries a save within 15 seconds even while input continues", async () => {
    const { queue, save } = fixture();
    for (let index = 0; index < 30; index++) {
      queue.edit({ ...queue.snapshot().draft.fields, content: `continuous ${index}` });
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1].fields.content).toBe("continuous 29");
  });
});
