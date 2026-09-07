import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { type JournalDraft, type JournalEntry, newJournalDraft } from "@/components/Journal/types";
import { JournalDraftsPage } from "@/pages/Journal";

const state = vi.hoisted(() => ({ drafts: [] as JournalDraft[], entry: undefined as JournalEntry | undefined }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({ data: queryKey[2] === "entry" ? state.entry : state.drafts, isPending: false }),
}));
vi.mock("@/hooks/useJournalQueries", () => ({
  useJournalSettings: () => ({ data: { timeZone: "UTC" } }),
  useRefreshJournal: () => () => Promise.resolve(),
}));
vi.mock("@/components/Journal/session", () => ({ useJournalAPI: () => ({ identity: { owner: "7" } }) }));
vi.mock("@/components/Journal/JournalEditor", () => ({
  JournalEditor: ({ initialDraft }: { initialDraft: JournalDraft }) => (
    <div data-testid="recovered-editor">{initialDraft.fields.content}</div>
  ),
}));

describe("Journal recovery navigation", () => {
  it("keeps the recovered editor mounted when acknowledgement removes its source record", async () => {
    const draft = newJournalDraft("7", "2026-09-07");
    draft.fields.content = "尚未提交的中文正文";
    state.drafts = [draft];
    const page = (
      <MemoryRouter initialEntries={[`/journal/drafts/${draft.draftId}`]}>
        <Routes>
          <Route path="/journal/drafts/:uid" element={<JournalDraftsPage />} />
        </Routes>
      </MemoryRouter>
    );
    const result = render(page);
    expect(await screen.findByTestId("recovered-editor")).toHaveTextContent("尚未提交的中文正文");
    state.drafts = [];
    result.rerender(
      <MemoryRouter initialEntries={[`/journal/drafts/${draft.draftId}`]}>
        <Routes>
          <Route path="/journal/drafts/:uid" element={<JournalDraftsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("recovered-editor")).toHaveTextContent("尚未提交的中文正文");
    expect(screen.queryByText("未找到这份本地草稿。")).not.toBeInTheDocument();
  });
});

it("refresh reads latest local content instead of the original new-entry snapshot", async () => {
  const source = newJournalDraft("7", "2026-09-07");
  const latest = { ...source, draftId: crypto.randomUUID(), fields: { ...source.fields, content: "断网后最新内容" } };
  state.drafts = [latest, source];
  state.entry = undefined;
  render(
    <MemoryRouter initialEntries={[{ pathname: `/journal/drafts/${source.draftId}`, state: { entryUid: source.uid } }]}>
      <Routes>
        <Route path="/journal/drafts/:uid" element={<JournalDraftsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByTestId("recovered-editor")).toHaveTextContent("断网后最新内容");
});

it("refresh after synchronization opens the server record when local recovery has been cleaned", async () => {
  const source = newJournalDraft("7", "2026-09-07");
  state.drafts = [];
  state.entry = {
    metadata: { uid: source.uid, entryDate: "2026-09-07", title: "已同步", version: "3", imageCount: 0 },
    content: "服务器已保存正文",
    attachmentUids: [],
  };
  render(
    <MemoryRouter initialEntries={[{ pathname: `/journal/drafts/${source.draftId}`, state: { entryUid: source.uid } }]}>
      <Routes>
        <Route path="/journal/drafts/:uid" element={<JournalDraftsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByTestId("recovered-editor")).toHaveTextContent("服务器已保存正文");
});
