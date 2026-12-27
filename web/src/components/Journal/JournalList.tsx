import { Button, buttonClasses, Spinner } from "@usememos/ui";
import { BookOpenIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, ImageIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useJournalEntry } from "@/hooks/useJournalQueries";
import { cn } from "@/lib/utils";
import { journalMonthLabel } from "./calendar";
import { JournalMarkdown } from "./JournalMarkdown";
import { type JournalSummary, journalToday } from "./types";
import { JournalErrorNotice } from "./ui";

const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "UTC" });

export function JournalEmpty({ message, showAll = false }: { message: string; showAll?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-mu-text-secondary">
      <BookOpenIcon className="mu-icon" aria-hidden />
      <p className="mu-body">{message}</p>
      {showAll && (
        <Link to="/journal" className={buttonClasses({ variant: "neutral", size: "sm" })}>
          查看全部记录
        </Link>
      )}
    </div>
  );
}

function Preview({ uid }: { uid: string }) {
  // Body and private images are fetched only after an explicit preview request.
  const entry = useJournalEntry(uid);
  if (entry.isPending) return <Spinner />;
  if (entry.error) return <JournalErrorNotice error={entry.error} />;
  return entry.data?.content ? (
    <JournalMarkdown content={entry.data.content} />
  ) : (
    <p className="mu-body text-mu-text-secondary">暂无正文</p>
  );
}

export const originLabels = {
  all: "全部记录",
  month: "当月记录",
  day: "当日记录",
  search: "搜索结果",
  trash: "回收站",
  drafts: "待同步内容",
};

type ListProps = {
  entries: JournalSummary[];
  timeZone: string;
  origin: keyof typeof originLabels;
  onSelect?: (entry: JournalSummary) => void;
};

function EntryRow({
  entry,
  origin,
  onSelect,
  clock,
}: Pick<ListProps, "origin" | "onSelect"> & { entry: JournalSummary; clock: Intl.DateTimeFormat }) {
  const [expanded, setExpanded] = useState(false);
  const title = entry.title?.trim() || "无标题记录";
  const timestamp = entry.createTime || entry.updateTime;
  const content = (
    <>
      <span className={cn("min-w-0 flex-1 truncate mu-body font-medium", !entry.title?.trim() && "text-mu-text-secondary")}>{title}</span>
      {entry.imageCount > 0 && (
        <span className="inline-flex items-center gap-1 mu-caption text-mu-text-secondary" aria-label={`${entry.imageCount} 张图片`}>
          <ImageIcon className="mu-icon-sm" aria-hidden />
          {entry.imageCount}
        </span>
      )}
      {timestamp && (
        <time
          className="shrink-0 mu-caption tabular-nums text-mu-text-secondary"
          dateTime={timestamp}
          title={new Date(timestamp).toLocaleString("zh-CN", { timeZone: clock.resolvedOptions().timeZone })}
        >
          {clock.format(new Date(timestamp))}
        </time>
      )}
    </>
  );
  const row = "mu-focus flex min-w-0 flex-1 items-center gap-3 rounded-mu-md border border-transparent px-2 py-3 text-start";
  return (
    <li className="min-w-0">
      <div className="flex items-center rounded-mu-md hover:bg-mu-hover">
        {onSelect ? (
          <button type="button" className={row} onClick={() => onSelect(entry)}>
            {content}
            <ChevronRightIcon className="mu-icon-sm text-mu-text-secondary" aria-hidden />
          </button>
        ) : (
          <>
            <Link to={`/journal/entries/${entry.uid}`} state={{ journalOrigin: origin }} className={row} title={title}>
              {content}
            </Link>
            <Button
              variant="ghost"
              aria-label={`${expanded ? "收起" : "预览"} · ${title}`}
              aria-expanded={expanded}
              title={expanded ? "收起正文" : "预览正文"}
              icon={expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
              onClick={() => setExpanded(!expanded)}
            />
          </>
        )}
      </div>
      {expanded && (
        <div className="mx-2 mb-4 min-w-0 border-s-2 border-mu-line ps-4">
          <div className="max-h-72 overflow-auto pe-2 mu-body">
            <Preview uid={entry.uid} />
          </div>
          <Link
            className="mt-3 inline-flex items-center gap-1 mu-caption text-mu-text-secondary hover:text-mu-text"
            state={{ journalOrigin: origin }}
            to={`/journal/entries/${entry.uid}`}
          >
            查看完整记录
            <ChevronRightIcon className="mu-icon-sm" aria-hidden />
          </Link>
        </div>
      )}
    </li>
  );
}

// Preserve the API's date and same-day ordering across page boundaries.
function groupEntries(entries: JournalSummary[]) {
  const months = new Map<string, Map<string, JournalSummary[]>>();
  for (const entry of entries) {
    const key = entry.entryDate.slice(0, 7);
    const days = months.get(key) ?? new Map<string, JournalSummary[]>();
    months.set(key, days);
    const rows = days.get(entry.entryDate) ?? [];
    days.set(entry.entryDate, rows);
    rows.push(entry);
  }
  return months;
}

export function JournalList({ entries, timeZone, origin, onSelect }: ListProps) {
  const today = journalToday(timeZone);
  const clock = new Intl.DateTimeFormat("zh-CN", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const rows = (items: JournalSummary[]) => (
    <ul className={cn("min-w-0 flex-1", origin === "day" && "divide-y divide-mu-line/60")}>
      {items.map((entry) => (
        <EntryRow key={entry.uid} entry={entry} origin={origin} clock={clock} onSelect={onSelect} />
      ))}
    </ul>
  );
  if (origin === "day" || origin === "drafts") return rows(entries);
  return (
    <div className="space-y-8">
      {Array.from(groupEntries(entries), ([month, days]) => (
        <section key={month}>
          {origin !== "month" && (
            <h2 className="mb-1 flex items-center gap-3 mu-label font-medium text-mu-text-secondary">
              {origin === "all" ? (
                <Link
                  className="mu-focus inline-flex items-center gap-1 rounded-mu-md border border-transparent hover:text-mu-text"
                  to={`/journal?month=${month}`}
                  title="只看这个月"
                >
                  {journalMonthLabel(month)}
                  <ChevronRightIcon className="mu-icon-sm" aria-hidden />
                </Link>
              ) : (
                journalMonthLabel(month)
              )}
              <span className="h-px flex-1 bg-mu-line" />
            </h2>
          )}
          <div className="divide-y divide-mu-line/60">
            {Array.from(days, ([date, items]) => (
              <div key={date} className="flex items-start gap-2 py-1 sm:gap-5">
                <Link
                  to={`/journal/day/${date}`}
                  aria-label={`查看 ${date} 的记录`}
                  className={cn(
                    "mu-focus flex w-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-mu-md border border-transparent py-1.5 hover:bg-mu-hover sm:h-11 sm:w-20 sm:flex-row sm:gap-2",
                    date === today && "text-mu-accent",
                  )}
                >
                  <time dateTime={date} className="mu-label font-medium tabular-nums">
                    {date.slice(-2)}
                  </time>
                  <span className={cn("mu-caption", date !== today && "text-mu-text-secondary")}>
                    {date === today ? "今天" : weekday.format(new Date(date))}
                  </span>
                </Link>
                {rows(items)}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
