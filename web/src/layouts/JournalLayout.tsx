import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { JournalSessionBoundary } from "@/components/Journal/session";
import { journalToday } from "@/components/Journal/types";
import { JournalButton, JournalErrorNotice } from "@/components/Journal/ui";
import MobileHeader from "@/components/MobileHeader";
import { useJournalDates, useJournalSettings } from "@/hooks/useJournalQueries";

function JournalNavigation() {
  const { data: settings, error } = useJournalSettings();
  const today = journalToday(settings?.timeZone || "UTC");
  const [month, setMonth] = useState(today.slice(0, 7));
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);
  const [year, monthNumber] = month.split("-").map(Number);
  const count = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const offset = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7;
  const dates = useJournalDates(`${month}-01`, `${month}-${count}`);
  const counts = new Map(dates.data?.dates.map((day) => [day.date, day.count]) ?? []);
  const navigation = (
    <div className="space-y-6 p-4">
      <div>
        <h1 className="text-xl font-semibold">记录</h1>
        <p className="mt-1 text-xs text-muted-foreground">留给自己的文字</p>
      </div>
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
            className={({ isActive }) => `block rounded-lg px-3 py-2 text-sm ${isActive ? "bg-accent font-medium" : "hover:bg-muted"}`}
          >
            {label}
          </NavLink>
        ))}
      </nav>
      <div className="space-y-3">
        <label className="block text-sm">
          浏览月份
          <input
            aria-label="浏览月份"
            type="month"
            value={month}
            onChange={(event) => {
              if (event.target.value) setMonth(event.target.value);
            }}
            className="mt-2 w-full rounded-md border border-border bg-background p-2"
          />
        </label>
        <div className="grid grid-cols-7 gap-1 text-center text-xs">
          {["一", "二", "三", "四", "五", "六", "日"].map((day) => (
            <span key={day} className="pb-1 text-muted-foreground">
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
                className={`flex h-9 flex-col items-center justify-center rounded-md hover:bg-muted ${date === today ? "ring-1 ring-primary" : ""} ${location.pathname.endsWith(date) ? "bg-accent" : ""}`}
              >
                {i + 1}
                <span className={`mt-0.5 h-1 w-1 rounded-full ${number ? "bg-primary" : "bg-transparent"}`} />
              </Link>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">圆点表示当天有记录</p>
        <JournalErrorNotice error={error || dates.error} />
      </div>
      <p className="text-xs text-muted-foreground">记录时区：{settings?.timeZone || "加载中…"}</p>
    </div>
  );
  return (
    <>
      <MobileHeader>
        <JournalButton onClick={() => setOpen(!open)}>日期与记录导航</JournalButton>
      </MobileHeader>
      {open && (
        <div className="fixed inset-0 z-40 bg-black/30 md:hidden" onClick={() => setOpen(false)}>
          <aside className="h-full w-72 overflow-y-auto bg-background" onClick={(event) => event.stopPropagation()}>
            {navigation}
          </aside>
        </div>
      )}
      <aside className="sticky top-0 hidden h-svh w-64 shrink-0 overflow-y-auto border-r border-border md:block">{navigation}</aside>
    </>
  );
}

export default function JournalLayout() {
  useEffect(() => {
    document.title = "记录 · Memos";
  }, []);
  return (
    <JournalSessionBoundary>
      <section className="flex min-h-svh w-full flex-col md:flex-row">
        <JournalNavigation />
        <div className="mx-auto w-full min-w-0 max-w-4xl flex-1 px-4 py-5 sm:px-8 md:py-8">
          <Outlet />
        </div>
      </section>
    </JournalSessionBoundary>
  );
}
