import { Button, buttonClasses, Input, Popover } from "@usememos/ui";
import {
  CalendarDaysIcon,
  CalendarSearchIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudOffIcon,
  DownloadIcon,
  ListIcon,
  type LucideIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { Link, matchPath, useLocation } from "react-router-dom";
import { getChipClassName } from "@/components/ActivityCalendar/cellStyles";
import {
  SIDEBAR_ROW_CLASSES,
  SidebarRowIconSlot,
  sidebarRowStateAttributes,
  sidebarRowStateClasses,
} from "@/components/AppSidebar/SidebarRow";
import { SIDEBAR_SECTION_CONTENT_CLASSES, SIDEBAR_SECTION_STACK_CLASSES } from "@/components/AppSidebar/SidebarSection";
import { useAppSidebar } from "@/contexts/AppSidebarContext";
import { useJournalDates, useJournalSettings } from "@/hooks/useJournalQueries";
import { cn } from "@/lib/utils";
import { journalMonthLabel, journalMonthRange, shiftJournalMonth } from "./calendar";
import { journalToday } from "./types";
import { JournalErrorNotice } from "./ui";

function MonthJump({ month, onChange }: { month: string; onChange: (month: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={<Button variant="ghost" size="xs" aria-label="跳转到月份" title="跳转到月份" icon={<CalendarSearchIcon />} />}
      />
      <Popover.Popup align="end" aria-label="跳转到月份">
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("month");
            if (typeof value === "string" && journalMonthRange(value)) {
              onChange(value);
              setOpen(false);
            }
          }}
        >
          <Input
            aria-label="浏览月份"
            type="month"
            name="month"
            min="0001-01"
            max="9999-12"
            required
            defaultValue={month}
            placeholder="YYYY-MM"
            pattern="(?!0000)[0-9]{4}-(0[1-9]|1[0-2])"
          />
          <Button type="submit">跳转</Button>
        </form>
      </Popover.Popup>
    </Popover.Root>
  );
}

interface CalendarProps {
  today: string;
  selectedDate?: string;
  selectedMonth?: string;
}

function JournalCalendar({ today, selectedDate, selectedMonth }: CalendarProps) {
  const { setMobileOpen } = useAppSidebar();
  const [browsing, setBrowsing] = useState<string>();
  const month = browsing ?? selectedMonth ?? selectedDate?.slice(0, 7) ?? today.slice(0, 7);
  const { startDate, endDate } = journalMonthRange(month)!;
  const dates = useJournalDates(startDate, endDate);
  const counts = new Map(dates.data?.dates?.map((day) => [day.date, day.count]));
  const maxCount = Math.max(1, ...counts.values());
  const offset = (new Date(startDate).getUTCDay() + 6) % 7;
  const label = journalMonthLabel(month);

  return (
    <section aria-label="记录日历" className="space-y-2">
      <header className="flex items-center gap-0.5 pe-1">
        <Link
          to={`/journal?month=${month}`}
          aria-label={`查看${label}的记录`}
          aria-current={selectedMonth === month ? "page" : undefined}
          title="查看整月记录"
          onClick={() => setMobileOpen(false)}
          className={cn(
            buttonClasses({ variant: "ghost", size: "sm" }),
            "me-auto tabular-nums text-mu-text aria-[current=page]:bg-mu-hover",
          )}
        >
          {label}
        </Link>
        <MonthJump month={month} onChange={setBrowsing} />
        <Button
          variant="ghost"
          size="xs"
          aria-label="上个月"
          title="上个月"
          icon={<ChevronLeftIcon className="rtl:rotate-180" />}
          disabled={month === "0001-01"}
          onClick={() => setBrowsing(shiftJournalMonth(month, -1))}
        />
        <Button
          variant="ghost"
          size="xs"
          aria-label="下个月"
          title="下个月"
          icon={<ChevronRightIcon className="rtl:rotate-180" />}
          disabled={month === "9999-12"}
          onClick={() => setBrowsing(shiftJournalMonth(month, 1))}
        />
      </header>
      <div className="grid grid-cols-7 gap-y-1 text-center">
        {["一", "二", "三", "四", "五", "六", "日"].map((day) => (
          <span key={day} aria-hidden="true" className="mu-caption-xs text-mu-text-secondary">
            {day}
          </span>
        ))}
        {Array.from({ length: Number(endDate.slice(-2)) }, (_, i) => {
          const date = `${month}-${String(i + 1).padStart(2, "0")}`;
          const count = counts.get(date) ?? 0;
          const day = { date, label: i + 1, count, isCurrentMonth: true, isToday: date === today, isSelected: date === selectedDate };
          const description = `${date}${count ? `，${count} 条记录` : ""}`;
          return (
            <Link
              key={date}
              to={`/journal/day/${date}`}
              onClick={() => setMobileOpen(false)}
              title={description}
              aria-label={description}
              aria-current={day.isSelected ? "page" : day.isToday ? "date" : undefined}
              style={i === 0 ? { gridColumnStart: offset + 1 } : undefined}
              className="group/day flex h-7 items-center justify-center rounded-mu-md border border-transparent mu-focus select-none"
            >
              <span className={getChipClassName(day, maxCount, true)}>{day.label}</span>
            </Link>
          );
        })}
      </div>
      <JournalErrorNotice error={dates.error} />
    </section>
  );
}

export function JournalNavigation() {
  const { data: settings, error } = useJournalSettings();
  const today = journalToday(settings?.timeZone || "UTC");
  const { setMobileOpen } = useAppSidebar();
  const location = useLocation();
  const date = matchPath("/journal/day/:date", location.pathname)?.params.date;
  const selectedDate = date && journalMonthRange(date.slice(0, 7)) ? date : undefined;
  const month = matchPath("/journal", location.pathname) && new URLSearchParams(location.search).get("month");
  const selectedMonth = month && journalMonthRange(month) ? month : undefined;

  const row = (path: string, label: string, icon: LucideIcon) => {
    const active = !selectedMonth && !!matchPath({ path, end: path !== "/journal/drafts" }, location.pathname);
    const state = active ? "current" : "idle";
    return (
      <Link
        to={path}
        aria-current={active ? "page" : undefined}
        onClick={() => setMobileOpen(false)}
        {...sidebarRowStateAttributes(state)}
        className={cn(SIDEBAR_ROW_CLASSES, sidebarRowStateClasses(state))}
      >
        <SidebarRowIconSlot icon={icon} />
        <span className="truncate">{label}</span>
      </Link>
    );
  };

  return (
    <nav className={SIDEBAR_SECTION_STACK_CLASSES} aria-label="记录导航">
      <div className={SIDEBAR_SECTION_CONTENT_CLASSES}>
        {row("/journal", "全部记录", ListIcon)}
        {row(`/journal/day/${today}`, "今天", CalendarDaysIcon)}
        {row("/journal/search", "搜索记录", SearchIcon)}
      </div>
      <JournalCalendar key={location.key} today={today} selectedDate={selectedDate} selectedMonth={selectedMonth} />
      <div className={SIDEBAR_SECTION_CONTENT_CLASSES}>
        {row("/journal/drafts", "待同步内容", CloudOffIcon)}
        {row("/journal/trash", "回收站", Trash2Icon)}
        {row("/journal/export", "导出记录", DownloadIcon)}
      </div>
      <JournalErrorNotice error={error} />
    </nav>
  );
}
