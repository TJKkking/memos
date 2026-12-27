import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { journalDrafts } from "@/components/Journal/drafts";
import { JournalComposeProvider } from "@/components/Journal/JournalCompose";
import type { JournalDraft } from "@/components/Journal/types";
import { JournalDayPage, JournalDraftsPage } from "@/pages/Journal";

const api = vi.hoisted(() => ({ identity: { owner: "7", assert: vi.fn() }, entry: vi.fn() }));
vi.mock("@/components/Journal/session", () => ({ useJournalAPI: () => api }));
vi.mock("@/hooks/useJournalQueries", () => ({
  useJournalSettings: () => ({ data: { timeZone: "UTC" } }),
  useJournalEntries: () => ({ data: { pages: [] } }),
}));
vi.mock("@/components/Journal/JournalEditor", () => ({
  JournalEditor: ({ initialDraft }: { initialDraft: JournalDraft }) => <div>{initialDraft.uid}</div>,
}));

it("opens a new local entry immediately without reading a nonexistent remote record", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30000 } } });
  const list = vi.spyOn(journalDrafts, "list").mockResolvedValue([]);
  const save = vi.spyOn(journalDrafts, "put").mockResolvedValue();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/journal/day/2026-09-07"]}>
        <JournalComposeProvider>
          <Routes>
            <Route path="/journal/day/:date" element={<JournalDayPage />} />
            <Route path="/journal/drafts/:uid" element={<JournalDraftsPage />} />
          </Routes>
        </JournalComposeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(client.getQueryData(["journal", "7", "drafts"])).toEqual([]));
  fireEvent.click(screen.getByRole("button", { name: "新建记录" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  const draft = save.mock.calls[0][0];
  expect(draft.fields.entryDate).toBe("2026-09-07");
  expect(await screen.findByText(draft.uid)).toBeInTheDocument();
  expect(api.entry).not.toHaveBeenCalled();
  expect(list).toHaveBeenCalledOnce();
});
