import { Input } from "@usememos/ui";
import { useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { SIDEBAR_ROW_CLASSES, sidebarRowStateClasses } from "@/components/AppSidebar/SidebarRow";
import { useJournalDates, useJournalSettings } from "@/hooks/useJournalQueries";
import { cn } from "@/lib/utils";
import { journalToday } from "./types";
import { JournalErrorNotice } from "./ui";

export function JournalNavigation() {
  const { data: settings, error } = useJournalSettings();
  const today = journalToday(settings?.timeZone || "UTC");
  const [chosenMonth, setMonth] = useState<string>();
  const location = useLocation();
  const month = chosenMonth ?? location.pathname.match(/\/day\/(\d{4}-\d{2})-/)?.[1] ?? today.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const count = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const offset = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7;
  const dates = useJournalDates(`${month}-01`, `${month}-${count}`);
  const counts = new Map(dates.data?.dates?.map((day) => [day.date, day.count]) ?? []);
  return (
    <div className="space-y-5">
      <nav className="space-y-1" aria-label="记录导航">
        {[
          [`/journal/day/${today}`, "今天"],
          ["/journal/search", "搜索记录"],
          ["/journal/drafts", "待同步内容"],
          ["/journal/trash", "回收站"],
          ["/journal/export", "导出记录"],
        ].map(([path, label]) => (
          <NavLink
            key={path}
            to={path}
            className={({ isActive }) => cn(SIDEBAR_ROW_CLASSES, sidebarRowStateClasses(isActive ? "current" : "idle"))}
          >
            {label}
          </NavLink>
        ))}
      </nav>
      <div className="space-y-3">
        <label className="block mu-body">
          浏览月份
          <Input
            aria-label="浏览月份"
            type="month"
            value={month}
            onChange={(event) => {
              if (event.target.value) setMonth(event.target.value);
            }}
            className="mt-2 w-full"
          />
        </label>
        <div className="grid grid-cols-7 gap-1 text-center mu-caption">
          {["一", "二", "三", "四", "五", "六", "日"].map((day) => (
            <span key={day} className="pb-1 text-mu-text-secondary">
              {day}
            </span>
          ))}
          {Array.from({ length: offset }, (_, i) => (
            <span key={`empty-${i}`} />
          ))}
          {Array.from({ length: count }, (_, i) => {
            const date = `${month}-${String(i + 1).padStart(2, "0")}`;
            const number = counts.get(date) ?? 0;
            return (
              <Link
                key={date}
                to={`/journal/day/${date}`}
                aria-label={`${date}${number ? `，${number} 条记录` : ""}`}
                className={cn(
                  "border mu-focus flex h-9 flex-col items-center justify-center rounded-mu-md hover:bg-mu-hover",
                  date === today ? "border-mu-accent" : "border-transparent",
                  location.pathname.endsWith(date) && "bg-mu-hover text-mu-text",
                )}
              >
                {i + 1}
                <span className={`mt-0.5 h-1 w-1 rounded-full ${number ? "bg-mu-accent" : "bg-transparent"}`} />
              </Link>
            );
          })}
        </div>
        <p className="mu-caption text-mu-text-secondary">圆点表示当天有记录</p>
        <JournalErrorNotice error={error || dates.error} />
      </div>
      <p className="mu-caption text-mu-text-secondary">记录时区：{settings?.timeZone || "加载中…"}</p>
    </div>
  );
}
