import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { type JournalDraft, newJournalDraft } from "@/components/Journal/types";
import { JournalDraftsPage } from "@/pages/Journal";

const state = vi.hoisted(() => ({ drafts: [] as JournalDraft[] }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: state.drafts, isPending: false }) }));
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
