import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, buttonClasses, Checkbox, Input, Spinner } from "@usememos/ui";
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudOffIcon,
  HistoryIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from "react-router-dom";
import { journalMonthLabel, journalMonthRange, shiftJournalMonth } from "@/components/Journal/calendar";
import { downloadBlob, exportJournalDraft, journalDrafts } from "@/components/Journal/drafts";
import { JournalEditor } from "@/components/Journal/JournalEditor";
import { JournalEmpty, JournalList, originLabels } from "@/components/Journal/JournalList";
import { JournalMarkdown } from "@/components/Journal/JournalMarkdown";
import { journalSync } from "@/components/Journal/runtime";
import { useJournalAPI } from "@/components/Journal/session";
import { type JournalDraft, type JournalRevision, type JournalSummary, journalToday, newJournalDraft } from "@/components/Journal/types";
import { JournalDialog, JournalErrorNotice } from "@/components/Journal/ui";
import { useJournalEntries, useJournalEntry, useJournalRevisions, useJournalSettings, useRefreshJournal } from "@/hooks/useJournalQueries";

function formatTime(time: string | undefined, timeZone: string): string {
  return time ? new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(time)) : "";
}

// Concurrent saves may move a row across the offset between two requests.
function journalRows(result: ReturnType<typeof useJournalEntries>) {
  const byId = new Map<string, JournalSummary>();
  for (const page of result.data?.pages ?? []) {
    for (const item of page.entries ?? []) if (!byId.has(item.uid)) byId.set(item.uid, item);
  }
  return [...byId.values()];
}

function JournalPagination({ result }: { result: ReturnType<typeof useJournalEntries> }) {
  if (result.error)
    return (
      <div className="space-y-3">
        <JournalErrorNotice error={result.error} />
        <Button disabled={result.isFetching} onClick={() => void (result.isFetchNextPageError ? result.fetchNextPage() : result.refetch())}>
          重试
        </Button>
      </div>
    );
  if (result.isPending)
    return (
      <div className="flex items-center justify-center gap-2 py-8 mu-body text-mu-text-secondary">
        <Spinner />
        正在读取记录…
      </div>
    );
  if (!result.hasNextPage) return null;
  return (
    <div className="flex justify-center">
      <Button disabled={result.isFetching} onClick={() => void result.fetchNextPage()}>
        {result.isFetchingNextPage ? "加载中…" : "加载更多"}
      </Button>
    </div>
  );
}

function nearbyDate(date: string, step: number) {
  const day = new Date(date);
  if (Number.isNaN(day.valueOf())) return null;
  day.setUTCDate(day.getUTCDate() + step);
  return day.getUTCFullYear() > 0 && day.getUTCFullYear() <= 9999 ? day.toISOString().slice(0, 10) : null;
}

export function JournalListPage() {
  const [params] = useSearchParams();
  return <JournalBrowser range={journalMonthRange(params.get("month"))} />;
}

export function JournalDayPage() {
  const { date } = useParams();
  return <JournalBrowser date={date} />;
}

function JournalBrowser({ date, range }: { date?: string; range?: ReturnType<typeof journalMonthRange> }) {
  const api = useJournalAPI();
  const settings = useJournalSettings();
  const timeZone = settings.data?.timeZone || "UTC";
  const today = journalToday(timeZone);
  const month = range?.startDate.slice(0, 7);
  const selected = date || today;
  const list = useJournalEntries(date ? { date } : (range ?? {}));
  const queries = useQueryClient();
  const draftKey = ["journal", api.identity.owner, "drafts"];
  const local = useQuery({
    queryKey: draftKey,
    gcTime: 0,
    queryFn: () => journalDrafts.list(api.identity.owner),
    refetchInterval: date ? 1000 : false,
    retry: false,
  });
  const navigate = useNavigate();
  const [createError, setCreateError] = useState<unknown>();
  const [creating, setCreating] = useState(false);
  const pendingByUID = new Map<string, JournalDraft>();
  for (const item of local.data ?? []) {
    if (item.fields.entryDate === date && !pendingByUID.has(item.uid)) pendingByUID.set(item.uid, item);
  }
  const entries = journalRows(list).filter((item) => !pendingByUID.has(item.uid));
  const localEntries: JournalSummary[] = [...pendingByUID.values()].map((item) => ({
    uid: item.uid,
    entryDate: item.fields.entryDate,
    title: item.fields.title,
    version: item.version,
    imageCount: item.images.length,
    updateTime: new Date(item.modifiedAt).toISOString(),
  }));
  const create = async () => {
    setCreating(true);
    setCreateError(undefined);
    try {
      const draft = newJournalDraft(api.identity.owner, selected);
      await journalDrafts.put(draft);
      // Prime the drafts page before navigating so it never requests an unsaved entry.
      await queries.cancelQueries({ queryKey: draftKey });
      api.identity.assert();
      queries.setQueryData<JournalDraft[]>(draftKey, (previous) => [draft, ...(previous ?? []).filter((item) => item.key !== draft.key)]);
      navigate(`/journal/drafts/${draft.draftId}`, { state: { entryUid: draft.uid } });
    } catch (error) {
      setCreateError(error);
      setCreating(false);
    }
  };
  const count = entries.length;
  const heading = date ? (date === today ? "今天" : date) : month ? journalMonthLabel(month) : "全部记录";
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="mu-heading font-medium">{heading}</h1>
          {!date && !list.isPending && !list.error && (
            <span className="mu-caption text-mu-text-secondary">
              {list.hasNextPage ? "已加载 " : ""}
              {count} 篇
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Link
            className={buttonClasses({ variant: "ghost", iconOnly: true })}
            to="/journal/search"
            title="搜索记录"
            aria-label="搜索标题和正文"
          >
            <SearchIcon className="mu-icon" />
          </Link>
          <Button
            variant="primary"
            title={date ? undefined : "新建今天的记录"}
            disabled={creating || (!date && !settings.data)}
            onClick={() => void create()}
            icon={<PlusIcon />}
          >
            {month && month !== today.slice(0, 7) ? "写今天" : "新建记录"}
          </Button>
        </div>
      </header>
      {(month || date) && (
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/journal" className={buttonClasses({ variant: "ghost", size: "sm" })}>
            <ArrowLeftIcon className="mu-icon-sm" />
            全部记录
          </Link>
          <div className="ms-auto flex items-center gap-2">
            {([-1, 1] as const).map((step) => {
              const next = month ? shiftJournalMonth(month, step) : nearbyDate(selected, step);
              if (!next || (month && !journalMonthRange(next))) return null;
              const Icon = step < 0 ? ChevronLeftIcon : ChevronRightIcon;
              const label = month ? (step < 0 ? "前一个月" : "后一个月") : step < 0 ? "前一天" : "后一天";
              return (
                <Link
                  key={step}
                  className={buttonClasses({ variant: "ghost", iconOnly: true })}
                  title={label}
                  aria-label={label}
                  to={month ? `/journal?month=${next}` : `/journal/day/${next}`}
                >
                  <Icon className="mu-icon" />
                </Link>
              );
            })}
            {date && date !== today && (
              <Link to={`/journal/day/${today}`} className={buttonClasses({ variant: "neutral", size: "sm" })}>
                回到今天
              </Link>
            )}
          </div>
        </div>
      )}
      <JournalErrorNotice error={createError || settings.error || local.error} />
      {!date && !!local.data?.length && (
        <Link
          to="/journal/drafts"
          className="flex items-center gap-2 rounded-mu-md bg-mu-well px-3 py-2 mu-body text-mu-text-secondary hover:text-mu-text"
        >
          <CloudOffIcon className="mu-icon" />
          {local.data.length} 份本机内容待同步
          <ChevronRightIcon className="mu-icon-sm ms-auto" />
        </Link>
      )}
      {localEntries.length > 0 && (
        <section>
          <h2 className="mu-caption text-mu-text-secondary">待同步内容</h2>
          <JournalList
            entries={localEntries}
            timeZone={timeZone}
            origin="drafts"
            onSelect={(entry) => {
              const item = pendingByUID.get(entry.uid)!;
              navigate(`/journal/drafts/${item.draftId}`, { state: { entryUid: item.uid } });
            }}
          />
        </section>
      )}
      {entries.length > 0 && <JournalList entries={entries} timeZone={timeZone} origin={date ? "day" : month ? "month" : "all"} />}
      {!list.isPending && !list.error && !entries.length && !localEntries.length && (
        <JournalEmpty message={date ? "这一天还没有记录。" : month ? "这个月还没有记录。" : "还没有记录，写下第一篇吧。"} />
      )}
      <JournalPagination result={list} />
    </div>
  );
}

export function JournalEntryPage() {
  const { uid = "" } = useParams();
  const api = useJournalAPI();
  const entry = useJournalEntry(uid);
  const source = useLocation().state?.journalOrigin;
  const origin = Object.hasOwn(originLabels, source) ? originLabels[source as keyof typeof originLabels] : undefined;
  const settings = useJournalSettings();
  const timeZone = settings.data?.timeZone || "UTC";
  const [draft, setDraft] = useState<JournalDraft>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState(false);
  const refresh = useRefreshJournal();
  const navigate = useNavigate();
  useEffect(() => {
    setDraft(undefined);
    setHistory(false);
  }, [uid]);
  if (draft)
    return (
      <JournalEditor
        key={draft.uid}
        initialDraft={draft}
        timeZone={timeZone}
        onRead={() => {
          setDraft(undefined);
          void entry.refetch();
        }}
      />
    );
  if (entry.isPending) return <p>正在读取记录…</p>;
  if (!entry.data) return <JournalErrorNotice error={entry.error || "记录不存在或无法读取"} />;
  const current = entry.data;
  const metadata = current.metadata;
  const edit = async () => {
    try {
      const active = journalSync.find(api.identity.owner, uid);
      if (active) {
        setDraft(active.snapshot().draft);
        return;
      }
      const drafts = (await journalDrafts.list(api.identity.owner)).filter((item) => item.uid === uid);
      if (drafts.length) {
        setDraft(drafts[0]);
        return;
      }
      setDraft(newJournalDraft(api.identity.owner, metadata.entryDate, current));
    } catch {
      setDraft(newJournalDraft(api.identity.owner, metadata.entryDate, current));
      setError("无法在本机保存，请保持页面打开，等待同步完成。");
    }
  };
  const trash = async () => {
    if (!window.confirm("将这条记录移入回收站？正文、历史和图片仍可恢复。")) return;
    setBusy(true);
    try {
      await api.action(uid, String(metadata.version), "trash");
      await refresh();
      navigate(`/journal/day/${metadata.entryDate}`);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {origin ? (
          <Button variant="ghost" icon={<ArrowLeftIcon />} onClick={() => navigate(-1)}>
            {origin}
          </Button>
        ) : (
          <Link className={buttonClasses({ variant: "ghost" })} to={metadata.deleteTime ? "/journal/trash" : "/journal"}>
            <ArrowLeftIcon className="mu-icon" />
            {metadata.deleteTime ? "回收站" : "全部记录"}
          </Link>
        )}
        <div className="flex flex-wrap gap-2">
          <Button icon={<HistoryIcon />} onClick={() => setHistory(true)}>
            历史版本
          </Button>
          {!metadata.deleteTime && (
            <>
              <Button
                variant="primary"
                icon={<PencilIcon />}
                disabled={busy}
                onClick={() => {
                  void edit();
                }}
              >
                编辑
              </Button>
              <Button
                variant="ghost"
                icon={<Trash2Icon />}
                aria-label="移入回收站"
                title="移入回收站"
                disabled={busy}
                onClick={() => {
                  void trash();
                }}
              />
            </>
          )}
        </div>
      </div>
      <header>
        <h1 className="mu-heading font-medium wrap-anywhere">{metadata.title || "无标题记录"}</h1>
        <p className="mt-2 mu-caption text-mu-text-secondary">
          <Link className="hover:underline" to={`/journal/day/${metadata.entryDate}`}>
            {metadata.entryDate}
          </Link>{" "}
          {metadata.createTime && (
            <span title={formatTime(metadata.createTime, timeZone)}>
              {" "}
              · 写于{" "}
              {journalToday(timeZone, new Date(metadata.createTime)) === metadata.entryDate
                ? new Date(metadata.createTime).toLocaleTimeString("zh-CN", {
                    timeZone,
                    hour: "2-digit",
                    minute: "2-digit",
                    hourCycle: "h23",
                  })
                : formatTime(metadata.createTime, timeZone)}
            </span>
          )}
          {metadata.updateTime && formatTime(metadata.updateTime, timeZone) !== formatTime(metadata.createTime, timeZone) && (
            <span> · 最近保存 {formatTime(metadata.updateTime, timeZone)}</span>
          )}
        </p>
        {metadata.deleteTime && <p className="mt-3 mu-body text-mu-warning">这条记录位于回收站，恢复后可以编辑。</p>}
      </header>
      <JournalErrorNotice error={error} />
      <JournalMarkdown content={current.content} />

      {history && (
        <JournalHistory
          uid={uid}
          version={String(metadata.version)}
          trashed={!!metadata.deleteTime}
          timeZone={timeZone}
          onClose={() => setHistory(false)}
          onRestored={() => {
            setHistory(false);
            void entry.refetch();
            void refresh();
          }}
        />
      )}
    </article>
  );
}

function JournalHistory({
  uid,
  version,
  trashed,
  timeZone,
  onClose,
  onRestored,
}: {
  uid: string;
  version: string;
  trashed: boolean;
  timeZone: string;
  onClose: () => void;
  onRestored: () => void;
}) {
  const api = useJournalAPI();
  const revisions = useJournalRevisions(uid);
  const [selected, setSelected] = useState<JournalRevision>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const read = async (revision: JournalRevision) => {
    setBusy(true);
    setError(undefined);
    try {
      setSelected(await api.revision(uid, revision.uid));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  const restore = async () => {
    if (!selected || !window.confirm("恢复这个历史版本的日期、标题、正文和图片？当前内容会先保留为历史版本。")) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.action(uid, version, "restoreRevision", selected.uid);
      onRestored();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <JournalDialog title="历史版本" onClose={onClose}>
      <div className="space-y-4">
        <p className="mu-body text-mu-text-secondary">选择一个版本查看或恢复。</p>
        <JournalErrorNotice error={error || revisions.error} />
        <div className="max-h-56 divide-y divide-mu-line overflow-y-auto">
          {revisions.data?.pages
            .flatMap((page) => page.revisions ?? [])
            .map((revision) => (
              <button
                type="button"
                disabled={busy}
                className="border border-transparent mu-focus block w-full py-3 text-left mu-body hover:bg-mu-well"
                key={revision.uid}
                onClick={() => {
                  void read(revision);
                }}
              >
                {formatTime(revision.createTime, timeZone)} · {revision.title || "无标题记录"} · {revision.entryDate}
              </button>
            ))}
        </div>
        {revisions.isPending && <p>正在读取历史列表…</p>}
        {revisions.hasNextPage && (
          <Button
            onClick={() => {
              void revisions.fetchNextPage();
            }}
          >
            更多历史
          </Button>
        )}
        {selected && (
          <div className="space-y-4 border-t border-mu-line pt-4">
            <p className="font-medium">
              {selected.entryDate} · {selected.title || "无标题记录"}
            </p>
            <JournalMarkdown content={selected.content} />
            <Button
              variant="primary"
              disabled={busy || trashed}
              onClick={() => {
                void restore();
              }}
            >
              恢复此版本
            </Button>
            {trashed && <p className="mu-caption text-mu-text-secondary">先从回收站恢复记录，再选择历史版本。</p>}
          </div>
        )}
      </div>
    </JournalDialog>
  );
}

export function JournalSearchPage() {
  const [query, setQuery] = useOutletContext<[string, (value: string) => void]>();
  const [input, setInput] = useState(query);
  const result = useJournalEntries({ search: query });
  const settings = useJournalSettings();
  const entries = journalRows(result);
  return (
    <div className="space-y-5">
      <h1 className="mu-heading font-medium">搜索记录</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(input.trim());
        }}
        className="flex gap-2"
      >
        <Input
          aria-label="记录搜索关键词"
          autoComplete="off"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          className="min-w-0 flex-1"
          placeholder="搜索标题和正文"
        />
        <Button type="submit" variant="primary" icon={<SearchIcon />} disabled={!input.trim()}>
          搜索
        </Button>
      </form>
      {query && (
        <>
          {!!entries.length && <JournalList entries={entries} timeZone={settings.data?.timeZone || "UTC"} origin="search" />}
          {!result.isPending && !result.error && !entries.length && <JournalEmpty message="没有找到匹配的记录。" showAll />}
          <JournalPagination result={result} />
        </>
      )}
    </div>
  );
}

export function JournalTrashPage() {
  const api = useJournalAPI();
  const result = useJournalEntries({ trashed: true });
  const settings = useJournalSettings();
  const [selected, setSelected] = useState<JournalSummary>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const refresh = useRefreshJournal();
  const entries = journalRows(result);
  const action = async (kind: "restore" | "purge") => {
    if (!selected) return;
    if (kind === "purge" && !window.confirm("永久删除这条记录、所有历史及图片？此操作无法在应用内撤销。")) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.action(selected.uid, String(selected.version), kind);
      if (kind === "purge") {
        const draft = (await journalDrafts.list(api.identity.owner)).find((item) => item.uid === selected.uid);
        if (draft) setError("记录已永久删除。本机仍有未同步的修改，可到“待同步内容”中另存或删除。");
      }
      setSelected(undefined);
      await refresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-5">
      <h1 className="mu-heading font-medium">回收站</h1>
      <p className="mu-body text-mu-text-secondary">记录、历史和图片保留在这里，不会自动清空。</p>
      <JournalErrorNotice error={error} />
      <JournalList entries={entries} timeZone={settings.data?.timeZone || "UTC"} origin="trash" onSelect={setSelected} />
      {!result.isPending && !result.error && !entries.length && <JournalEmpty message="回收站为空。" showAll />}
      <JournalPagination result={result} />
      {selected && (
        <JournalDialog title={selected.title || "无标题记录"} onClose={() => setSelected(undefined)}>
          <p className="mb-4">所属日期：{selected.entryDate}</p>
          <div className="flex flex-wrap gap-2">
            <Link to={`/journal/entries/${selected.uid}`} state={{ journalOrigin: "trash" }} className={buttonClasses()}>
              查看正文与历史
            </Link>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                void action("restore");
              }}
            >
              恢复记录
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                void action("purge");
              }}
            >
              永久删除
            </Button>
          </div>
        </JournalDialog>
      )}
    </div>
  );
}

export function JournalDraftsPage() {
  const { uid } = useParams();
  const location = useLocation();
  const entryUid = (location.state as { entryUid?: string } | null)?.entryUid;
  const api = useJournalAPI();
  const settings = useJournalSettings();
  const result = useQuery({
    queryKey: ["journal", api.identity.owner, "drafts"],
    queryFn: () => journalDrafts.list(api.identity.owner),
    refetchInterval: 1000,
    retry: false,
    gcTime: 0,
  });
  const [error, setError] = useState<unknown>();
  const [recovered, setRecovered] = useState<{ route: string; draft: JournalDraft }>();
  const navigate = useNavigate();
  const live = uid ? journalSync.findDraft(api.identity.owner, uid)?.snapshot().draft : undefined;
  const local = result.data?.find((item) => item.draftId === uid);
  const targetUID = live?.uid || local?.uid || entryUid;
  const latest = targetUID ? result.data?.find((item) => item.uid === targetUID) : undefined;
  const saved = useQuery({
    queryKey: ["journal", api.identity.owner, "entry", targetUID],
    queryFn: () => api.entry(targetUID!),
    enabled: !!targetUID && !live && !latest && !result.isPending,
    retry: false,
  });
  const [serverDraft, setServerDraft] = useState<JournalDraft>();
  useEffect(() => {
    if (targetUID && saved.data?.metadata && !live && !latest) {
      setServerDraft(newJournalDraft(api.identity.owner, saved.data.metadata.entryDate, saved.data));
    }
  }, [targetUID, saved.data, live, latest, api.identity.owner]);
  const draft = live || latest || (serverDraft?.uid === targetUID ? serverDraft : undefined);
  useEffect(() => {
    if (uid && draft && recovered?.route !== uid) setRecovered({ route: uid, draft });
  }, [uid, draft, recovered]);
  const activeDraft = recovered && recovered.route === uid ? recovered.draft : draft;
  if (uid && activeDraft)
    return (
      <JournalEditor
        key={uid}
        initialDraft={activeDraft}
        timeZone={settings.data?.timeZone || "UTC"}
        onRead={(entry) => navigate(`/journal/entries/${entry}`, { replace: true })}
      />
    );
  if (uid && (result.isPending || (targetUID && saved.isPending))) return <p>正在读取记录…</p>;
  return (
    <div className="space-y-5">
      <h1 className="mu-heading font-medium">待同步内容</h1>
      <p className="mu-body text-mu-text-secondary">这些内容已保存在此浏览器，尚未完成同步。</p>
      <JournalErrorNotice error={error || result.error || (uid && !result.isPending && !draft ? "未找到这份本机内容。" : undefined)} />
      {result.data?.map((item) => (
        <div key={item.key} className="space-y-3 rounded-mu-lg border border-mu-line p-4">
          <p className="font-medium">{item.fields.title || "无标题记录"}</p>
          <p className="mu-caption text-mu-text-secondary">
            {item.fields.entryDate} · {formatTime(new Date(item.modifiedAt).toISOString(), settings.data?.timeZone || "UTC")}
            {item.images.length > 0 && ` · ${item.images.length} 张图片`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              onClick={async () => {
                try {
                  // Fetch metadata before opening a recovered existing draft; the queue
                  // still uses its original base version so stale text cannot overwrite.
                  if (item.exists && !item.pending) await api.entry(item.uid);
                  setRecovered({ route: item.draftId, draft: item });
                  navigate(`/journal/drafts/${item.draftId}`, { state: { entryUid: item.uid } });
                } catch (failure) {
                  setError(failure);
                  setRecovered({ route: item.draftId, draft: item });
                  navigate(`/journal/drafts/${item.draftId}`, { state: { entryUid: item.uid } });
                }
              }}
            >
              继续编辑
            </Button>
            <Button
              onClick={() => {
                void exportJournalDraft(item).catch(setError);
              }}
            >
              导出副本
            </Button>
            <Button
              variant="danger"
              disabled={!!item.pending}
              onClick={async () => {
                if (window.confirm("删除这份尚未同步的内容及图片？已同步的记录不受影响。")) {
                  try {
                    await journalSync.discard(item);
                    await result.refetch();
                  } catch (failure) {
                    setError(failure);
                  }
                }
              }}
            >
              删除本机副本
            </Button>
          </div>
          {item.pending && <p className="mu-caption text-mu-text-secondary">同步尚未确认，可继续编辑以完成同步。</p>}
        </div>
      ))}
      {!result.isPending && !result.error && !result.data?.length && <JournalEmpty message="没有待同步的内容。" showAll />}
    </div>
  );
}

export function JournalExportPage() {
  const api = useJournalAPI();
  const settings = useJournalSettings();
  const refresh = useRefreshJournal();
  const [startDate, setStart] = useState("");
  const [endDate, setEnd] = useState("");
  const [includeHistory, setHistory] = useState(false);
  const [includeTrash, setTrash] = useState(false);
  const [timeZone, setTimeZone] = useState("");
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState("");
  const [controller, setController] = useState<AbortController>();
  const run = async () => {
    setError(undefined);
    setMessage("");
    const abort = new AbortController();
    setController(abort);
    try {
      const blob = await api.export(
        { startDate: startDate || undefined, endDate: endDate || undefined, includeHistory, includeTrash },
        abort.signal,
      );
      api.identity.assert();
      downloadBlob(blob, `journal-export-${journalToday(settings.data?.timeZone || "UTC")}.zip`);
      setMessage("导出完成，已开始下载。");
    } catch (failure) {
      setError(failure instanceof Error && failure.name === "AbortError" ? "导出已取消" : failure);
    } finally {
      setController(undefined);
    }
  };
  useEffect(() => () => controller?.abort(), [controller]);
  return (
    <div className="max-w-xl space-y-6">
      <h1 className="mu-heading font-medium">导出记录</h1>
      <p className="mu-body text-mu-text-secondary">将记录和图片下载为 ZIP 文件。留空日期即可导出全部记录。</p>
      <div className="flex flex-wrap gap-4">
        <label className="mu-body">
          开始日期（可空）
          <Input type="date" value={startDate} onChange={(event) => setStart(event.target.value)} className="mt-2 block" />
        </label>
        <label className="mu-body">
          结束日期（可空）
          <Input type="date" value={endDate} onChange={(event) => setEnd(event.target.value)} className="mt-2 block" />
        </label>
      </div>
      <div className="space-y-3">
        <label className="flex items-center gap-2 mu-body">
          <Checkbox checked={includeHistory} onCheckedChange={setHistory} />
          包括历史版本
        </label>
        <label className="flex items-center gap-2 mu-body">
          <Checkbox checked={includeTrash} onCheckedChange={setTrash} />
          包括回收站
        </label>
      </div>
      <JournalErrorNotice error={error} />
      {message && (
        <p role="status" className="mu-body">
          {message}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          variant="primary"
          disabled={!!controller}
          onClick={() => {
            void run();
          }}
        >
          {controller ? "正在导出…" : "导出 ZIP"}
        </Button>
        {controller && <Button onClick={() => controller.abort()}>取消</Button>}
      </div>
      <div className="space-y-3 border-t border-mu-line pt-6">
        <h2 className="font-medium">记录时区</h2>
        <p className="mu-body text-mu-text-secondary">
          当前：{settings.data?.timeZone || "加载中…"}。更改只影响“今天”和时间显示，不改变已有记录的所属日期。
        </p>
        <div className="flex gap-2">
          <Input
            aria-label="记录时区"
            placeholder="例如 Asia/Shanghai"
            value={timeZone}
            onChange={(event) => setTimeZone(event.target.value)}
            className="min-w-0 flex-1"
          />
          <Button
            disabled={!timeZone}
            onClick={async () => {
              try {
                await api.setTimeZone(timeZone);
                await refresh();
                setTimeZone("");
              } catch (failure) {
                setError(failure);
              }
            }}
          >
            更新时区
          </Button>
        </div>
      </div>
    </div>
  );
}
