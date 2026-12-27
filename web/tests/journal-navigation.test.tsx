import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { journalMonthRange, shiftJournalMonth } from "@/components/Journal/calendar";
import { JournalNavigation } from "@/components/Journal/JournalNavigation";

const { dates, setMobileOpen } = vi.hoisted(() => ({
  dates: vi.fn(() => ({ data: { dates: [{ date: "2024-02-29", count: 2 }] } })),
  setMobileOpen: vi.fn(),
}));
vi.mock("@/contexts/AppSidebarContext", () => ({ useAppSidebar: () => ({ setMobileOpen }) }));
vi.mock("@/hooks/useJournalQueries", () => ({
  useJournalSettings: () => ({ data: { timeZone: "UTC" } }),
  useJournalDates: dates,
}));

function renderNavigation(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <JournalNavigation />
    </MemoryRouter>,
  );
}

it("keeps journal month ranges inclusive across leap days and year boundaries", () => {
  expect(journalMonthRange("2024-02")).toEqual({ startDate: "2024-02-01", endDate: "2024-02-29" });
  expect(journalMonthRange("2023-02")?.endDate).toBe("2023-02-28");
  expect(journalMonthRange("2025-13")).toBeUndefined();
  expect(journalMonthRange("2025-1")).toBeUndefined();
  expect(shiftJournalMonth("2024-01", -1)).toBe("2023-12");
  expect(shiftJournalMonth("2023-12", 1)).toBe("2024-01");
});

it("opens a marked day, resets the calendar on navigation and closes the drawer on month-only changes", () => {
  renderNavigation("/journal?month=2024-02");
  expect(dates).toHaveBeenCalledWith("2024-02-01", "2024-02-29");
  const all = screen.getByRole("link", { name: "全部记录" });
  expect(all).not.toHaveAttribute("aria-current");
  const leapDay = () => screen.getByRole("link", { name: "2024-02-29，2 条记录" });
  fireEvent.click(leapDay());
  expect(leapDay()).toHaveAttribute("aria-current", "page");
  expect(all).not.toHaveAttribute("aria-current");

  fireEvent.click(screen.getByRole("button", { name: "下个月" }));
  const march = screen.getByRole("link", { name: "查看2024年3月的记录" });
  expect(march).toHaveAttribute("href", "/journal?month=2024-03");
  fireEvent.click(march);
  expect(screen.getByRole("link", { name: "查看2024年3月的记录" })).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("button", { name: "上个月" }));
  fireEvent.click(screen.getByRole("link", { name: "查看2024年2月的记录" }));
  expect(setMobileOpen).toHaveBeenCalledTimes(3);
  expect(setMobileOpen).toHaveBeenLastCalledWith(false);
  fireEvent.click(all);
  expect(all).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("link", { name: "搜索记录" }));
  expect(all).not.toHaveAttribute("aria-current");
});

it("jumps to a distant month without leaving the selected day", async () => {
  renderNavigation("/journal/day/2026-08-14");
  fireEvent.click(screen.getByRole("button", { name: "跳转到月份" }));
  const field = await screen.findByLabelText("浏览月份");
  expect(field).toHaveValue("2026-08");
  fireEvent.change(field, { target: { value: "2012-12" } });
  fireEvent.click(screen.getByRole("button", { name: "跳转" }));
  expect(dates).toHaveBeenLastCalledWith("2012-12-01", "2012-12-31");
  expect(screen.getByRole("link", { name: "查看2012年12月的记录" })).not.toHaveAttribute("aria-current");
});
