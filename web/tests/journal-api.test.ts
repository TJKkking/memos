import { beforeEach, describe, expect, it, vi } from "vitest";
import { JournalAPI } from "@/components/Journal/api";
import { JournalIdentity } from "@/components/Journal/identity";
import { newJournalDraft } from "@/components/Journal/types";
import { getRequestToken } from "@/connect";

vi.mock("@/connect", () => ({ getRequestToken: vi.fn() }));
const token = `a.${btoa(JSON.stringify({ sub: "7" }))}.b`;
beforeEach(() => {
  localStorage.setItem("memos_access_token", token);
  vi.mocked(getRequestToken).mockResolvedValue(token);
});

describe("Journal HTTP boundary", () => {
  it("creates only with valid CreateJournalEntry fields and browser bearer credentials", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ uid: "entry", version: "1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const api = new JournalAPI(new JournalIdentity("7"));
    const draft = newJournalDraft("7", "2026-09-07");
    await api.save(draft, {
      requestId: crypto.randomUUID(),
      fields: { ...draft.fields, content: "hello" },
      create: true,
      expectedVersion: "0",
      checkpoint: false,
    });
    const init = fetch.mock.calls[0][1] as RequestInit;
    expect(fetch.mock.calls[0][0]).toBe("/api/journal/entries");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
    expect(JSON.parse(String(init.body))).not.toHaveProperty("expectedVersion");
    expect(JSON.parse(String(init.body))).not.toHaveProperty("checkpoint");
  });
  it("rejects a late body after identity changes and aborts its in-progress response", async () => {
    let bodyResolve!: (value: unknown) => void;
    const body = new Promise((resolve) => {
      bodyResolve = resolve;
    });
    const response = { ok: true, status: 200, json: () => body } as Response;
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetch);
    const identity = new JournalIdentity("7");
    const api = new JournalAPI(identity);
    const read = api.settings();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    localStorage.removeItem("memos_access_token");
    identity.freeze();
    expect((fetch.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true);
    bodyResolve({ owner: "7", timeZone: "UTC" });
    await expect(read).rejects.toMatchObject({ kind: "identity" });
  });
  it("reuses action request IDs when an acknowledgement is lost", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("lost"))
      .mockResolvedValueOnce(new Response('{"version":"3"}', { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const api = new JournalAPI(new JournalIdentity("7"));
    await expect(api.action("entry", "2", "trash")).rejects.toThrow();
    await api.action("entry", "2", "trash");
    const bodies = fetch.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
    expect(bodies[0].requestId).toBe(bodies[1].requestId);
  });
  it("does not start an export if cancelled while waiting for a token", async () => {
    let tokenReady!: (token: string) => void;
    vi.mocked(getRequestToken).mockReturnValue(
      new Promise((resolve) => {
        tokenReady = resolve;
      }),
    );
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const api = new JournalAPI(new JournalIdentity("7"));
    const controller = new AbortController();
    const request = api.export({ includeHistory: false, includeTrash: false }, controller.signal);
    controller.abort();
    tokenReady(token);
    await expect(request).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
