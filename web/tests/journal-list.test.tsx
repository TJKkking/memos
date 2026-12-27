import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { journalDrafts } from "@/components/Journal/drafts";
import { JournalComposeProvider } from "@/components/Journal/JournalCompose";
import { registerJournalLeaveGuard } from "@/components/Journal/leave-guard";
import JournalLayout from "@/layouts/JournalLayout";
import { JournalDayPage, JournalEntryPage, JournalListPage, JournalSearchPage } from "@/pages/Journal";

const api = vi.hoisted(() => ({
  identity: { owner: "7", assert: vi.fn() },
  list: vi.fn(),
  entry: vi.fn(),
  search: vi.fn(),
  settings: vi.fn(async () => ({ timeZone: "Asia/Shanghai" })),
}));
vi.mock("@/components/Journal/session", () => ({ useJournalAPI: () => api }));

const first = { uid: "a", title: "湖边", entryDate: "2026-01-01", imageCount: 2, createTime: "2025-12-31T18:30:00Z" };
const second = { ...first, uid: "b", title: "" };
const third = { ...first, uid: "c", title: "跨年", entryDate: "2025-12-31" };
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(journalDrafts, "list").mockResolvedValue([]);
  api.entry.mockResolvedValue({ metadata: first, content: "正文只在需要时读取" });
});

function open(path = "/journal") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <JournalComposeProvider>
          <Routes>
            <Route path="/journal" element={<JournalLayout />}>
              <Route index element={<JournalListPage />} />
              <Route path="entries/:uid" element={<JournalEntryPage />} />
              <Route path="day/:date" element={<JournalDayPage />} />
              <Route path="search" element={<JournalSearchPage />} />
            </Route>
          </Routes>
        </JournalComposeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("lists all active dates without requesting bodies, and merges same-day rows across pages", async () => {
  api.list.mockResolvedValueOnce({ entries: [first], nextPageToken: "next" }).mockResolvedValueOnce({ entries: [first, second, third] });
  open();
  expect(await screen.findByText("湖边")).toBeInTheDocument();
  expect(api.list.mock.calls[0][0]).toMatchObject({ startDate: undefined, endDate: undefined, trashed: undefined, pageToken: "" });
  expect(screen.getByText("已加载 1 篇")).toBeInTheDocument();
  expect(screen.getByLabelText("2 张图片")).toBeInTheDocument();
  expect(await screen.findByText("02:30")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  expect(await screen.findByText("跨年")).toBeInTheDocument();
  expect(api.list.mock.calls[1][0].pageToken).toBe("next");
  expect(screen.getAllByText("湖边")).toHaveLength(1);
  expect(screen.getByText("无标题记录")).toBeInTheDocument();
  expect(screen.getByText("3 篇")).toBeInTheDocument();
  expect(screen.getAllByRole("link", { name: "查看 2026-01-01 的记录" })).toHaveLength(1);
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["2026年1月", "2025年12月"]);
  expect(api.entry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "预览 · 湖边" }));
  expect(await screen.findByText("正文只在需要时读取")).toBeInTheDocument();
  expect(api.entry).toHaveBeenCalledExactlyOnceWith("a");
  fireEvent.click(screen.getByRole("button", { name: "收起 · 湖边" }));
  expect(screen.queryByText("正文只在需要时读取")).not.toBeInTheDocument();
});

it("limits a month to its civil date range and clears the filter", async () => {
  api.list.mockResolvedValue({ entries: [] });
  open("/journal?month=2024-02");
  await screen.findByText("这个月还没有记录。");
  expect(api.list.mock.calls[0][0]).toMatchObject({ startDate: "2024-02-01", endDate: "2024-02-29" });
  expect(screen.getByRole("link", { name: "前一个月" })).toHaveAttribute("href", "/journal?month=2024-01");
  fireEvent.click(screen.getByRole("link", { name: "全部记录" }));
  await screen.findByText("还没有记录，写下第一篇吧。");
  expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: undefined, endDate: undefined }));
});

it("keeps the selected month on return and separates same-day navigation from opening an entry", async () => {
  api.list.mockResolvedValue({ entries: [first] });
  open("/journal?month=2026-01");
  fireEvent.click(await screen.findByText("湖边"));
  fireEvent.click(await screen.findByRole("button", { name: "当月记录" }));
  fireEvent.click(await screen.findByRole("link", { name: "查看 2026-01-01 的记录" }));
  await waitFor(() =>
    expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: "2026-01-01", endDate: "2026-01-01" })),
  );
  expect(screen.getByRole("link", { name: "前一天" })).toHaveAttribute("href", "/journal/day/2025-12-31");
});

it("keeps search terms available after reading without putting them in the URL", async () => {
  api.search.mockResolvedValue({ entries: [first] });
  open("/journal/search");
  expect(screen.getByLabelText("记录搜索关键词")).toHaveFocus();
  fireEvent.change(screen.getByLabelText("记录搜索关键词"), { target: { value: "湖边" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索" }));
  const link = await screen.findByRole("link", { name: /湖边/ });
  expect(link).toHaveAttribute("href", "/journal/entries/a");
  fireEvent.click(link);
  fireEvent.click(await screen.findByRole("button", { name: "搜索结果" }));
  expect(await screen.findByLabelText("记录搜索关键词")).toHaveValue("湖边");
  expect(await screen.findByText("湖边")).toBeInTheDocument();
});

it("offers a retry instead of treating a failed month request as empty", async () => {
  api.list.mockRejectedValueOnce(new Error("网络不可用")).mockResolvedValueOnce({ entries: [first] });
  open("/journal?month=2026-01");
  expect(await screen.findByRole("alert")).toHaveTextContent("网络不可用");
  expect(screen.queryByText("这个月还没有记录。")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("湖边")).toBeInTheDocument();
});

it("does not leave a blank draft if the current editor cancels navigation", async () => {
  api.list.mockResolvedValue({ entries: [] });
  const save = vi.spyOn(journalDrafts, "put").mockResolvedValue();
  const guard = vi.fn(async () => false);
  const unregister = registerJournalLeaveGuard(guard);
  try {
    open();
    const create = screen.getByRole("button", { name: "新建记录" });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(guard).toHaveBeenCalledOnce());
    await waitFor(() => expect(create).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});

it("allows retry after local draft storage fails and keeps the selected day", async () => {
  api.list.mockResolvedValue({ entries: [] });
  const save = vi.spyOn(journalDrafts, "put").mockRejectedValueOnce(new Error("无法存储")).mockRejectedValueOnce(new Error("请检查空间"));
  open("/journal/day/2026-02-08");
  const create = screen.getByRole("button", { name: "新建记录" });
  fireEvent.click(create);
  expect(await screen.findByRole("alert")).toHaveTextContent("无法存储");
  expect(create).toBeEnabled();
  fireEvent.click(create);
  expect(await screen.findByText("请检查空间")).toBeInTheDocument();
  expect(save.mock.calls[1][0].fields.entryDate).toBe("2026-02-08");
});
