import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { downloadBlob, draftBytes, exportJournalDraft, journalDrafts } from "@/components/Journal/drafts";
import { JournalEditor } from "@/components/Journal/JournalEditor";
import { JournalMarkdown } from "@/components/Journal/JournalMarkdown";
import { useJournalAPI } from "@/components/Journal/session";
import { type JournalDraft, type JournalRevision, type JournalSummary, journalToday, newJournalDraft } from "@/components/Journal/types";
import { JournalButton, JournalDialog, JournalErrorNotice } from "@/components/Journal/ui";
import { useJournalEntries, useJournalEntry, useJournalRevisions, useJournalSettings, useRefreshJournal } from "@/hooks/useJournalQueries";

function formatTime(time: string | undefined, timeZone: string): string {
  return time ? new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(time)) : "";
}

function EntryList({
  entries,
  timeZone,
  onSelect,
}: {
  entries: JournalSummary[];
  timeZone: string;
  onSelect?: (entry: JournalSummary) => void;
}) {
  return (
    <div className="divide-y divide-border">
      {entries.map((entry) => {
        const children = (
          <>
            <span className="block text-base font-medium">{entry.title || "无标题日记"}</span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {entry.entryDate} · 写于 {formatTime(entry.createTime, timeZone)}
              {entry.imageCount > 0 && ` · ${entry.imageCount} 张图片`}
            </span>
          </>
        );
        return onSelect ? (
          <button
            type="button"
            className="block w-full px-2 py-4 text-left hover:bg-muted/50"
            key={entry.uid}
            onClick={() => onSelect(entry)}
          >
            {children}
          </button>
        ) : (
          <Link className="block rounded-lg px-2 py-4 hover:bg-muted/50" key={entry.uid} to={`/journal/entries/${entry.uid}`}>
            {children}
          </Link>
        );
      })}
    </div>
  );
}

export function JournalDayPage() {
  const { date } = useParams();
  const api = useJournalAPI();
  const settings = useJournalSettings();
  const timeZone = settings.data?.timeZone || "UTC";
  const today = journalToday(timeZone);
  const selected = date || today;
  const list = useJournalEntries({ date: selected });
  const [draft, setDraft] = useState<JournalDraft>();
  const navigate = useNavigate();
  useEffect(() => {
    setDraft(undefined);
  }, [selected]);
  if (!date && settings.data) return <Navigate to={`/journal/day/${today}`} replace />;
  if (draft)
    return <JournalEditor key={draft.uid} initialDraft={draft} timeZone={timeZone} onRead={(uid) => navigate(`/journal/entries/${uid}`)} />;
  const entries = list.data?.pages.flatMap((page) => page.entries ?? []) ?? [];
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{selected === today ? "今天" : selected}</h2>
          <p className="mt-1 text-sm text-muted-foreground">一天可以写多篇，每篇独立保存。</p>
        </div>
        <JournalButton primary onClick={() => setDraft(newJournalDraft(api.identity.owner, selected))}>
          写一篇
        </JournalButton>
      </div>
      <JournalErrorNotice error={list.error || settings.error} />
      {list.isPending ? (
        <p className="text-sm text-muted-foreground">正在读取日期列表…</p>
      ) : entries.length ? (
        <EntryList entries={entries} timeZone={timeZone} />
      ) : (
        <div className="rounded-xl border border-dashed border-border p-10 text-center text-muted-foreground">
          这一天还没有日记。点“写一篇”开始。
        </div>
      )}
      {list.hasNextPage && (
        <JournalButton
          onClick={() => {
            void list.fetchNextPage();
          }}
          disabled={list.isFetchingNextPage}
        >
          加载更多
        </JournalButton>
      )}
    </div>
  );
}

export function JournalEntryPage() {
  const { uid = "" } = useParams();
  const api = useJournalAPI();
  const entry = useJournalEntry(uid);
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
  if (entry.isPending) return <p>正在读取日记…</p>;
  if (!entry.data) return <JournalErrorNotice error={entry.error || "日记不存在或无法读取"} />;
  const current = entry.data;
  const metadata = current.metadata;
  const edit = async () => {
    try {
      const drafts = (await journalDrafts.list(api.identity.owner)).filter((item) => item.uid === uid);
      if (drafts.length && window.confirm("此日记有未提交的本地草稿。打开待恢复草稿列表？取消则从服务器版本开始编辑，原草稿仍会保留。")) {
        navigate("/journal/drafts");
        return;
      }
      setDraft(newJournalDraft(api.identity.owner, metadata.entryDate, current));
    } catch {
      setDraft(newJournalDraft(api.identity.owner, metadata.entryDate, current));
      setError("本地恢复存储不可用，请确认服务器保存。");
    }
  };
  const trash = async () => {
    if (!window.confirm("将这篇日记移入回收站？正文、历史和图片仍可恢复。")) return;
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
        <Link className="text-sm text-muted-foreground hover:underline" to={`/journal/day/${metadata.entryDate}`}>
          ← {metadata.entryDate}
        </Link>
        <div className="flex flex-wrap gap-2">
          {!metadata.deleteTime && (
            <>
              <JournalButton
                primary
                disabled={busy}
                onClick={() => {
                  void edit();
                }}
              >
                编辑
              </JournalButton>
              <JournalButton
                disabled={busy}
                onClick={() => {
                  void trash();
                }}
              >
                移入回收站
              </JournalButton>
            </>
          )}
          <JournalButton onClick={() => setHistory(true)}>历史版本</JournalButton>
        </div>
      </div>
      <header>
        <h1 className="text-2xl font-semibold">{metadata.title || "无标题日记"}</h1>
        <p className="mt-2 text-xs text-muted-foreground">
          {metadata.entryDate} · 写于 {formatTime(metadata.createTime, timeZone)} · 最近保存 {formatTime(metadata.updateTime, timeZone)}
        </p>
        {metadata.deleteTime && <p className="mt-3 text-sm text-amber-700">这篇日记位于回收站，恢复后可以编辑。</p>}
      </header>
      <JournalErrorNotice error={error} />
      <JournalMarkdown content={current.content} />
      <div className="border-t border-border pt-4">
        <JournalButton onClick={() => navigate(`/journal/day/${journalToday(timeZone)}`)}>去今天再写一篇</JournalButton>
      </div>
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
        <p className="text-sm text-muted-foreground">自动保存保留最新正文；历史约每 5 分钟及显式保存时记录，不包含每次键击。</p>
        <JournalErrorNotice error={error || revisions.error} />
        <div className="max-h-56 divide-y divide-border overflow-y-auto">
          {revisions.data?.pages
            .flatMap((page) => page.revisions ?? [])
            .map((revision) => (
              <button
                type="button"
                disabled={busy}
                className="block w-full py-3 text-left text-sm hover:bg-muted"
                key={revision.uid}
                onClick={() => {
                  void read(revision);
                }}
              >
                {formatTime(revision.createTime, timeZone)} · {revision.title || "无标题日记"} · {revision.entryDate}
              </button>
            ))}
        </div>
        {revisions.isPending && <p>正在读取历史列表…</p>}
        {revisions.hasNextPage && (
          <JournalButton
            onClick={() => {
              void revisions.fetchNextPage();
            }}
          >
            更多历史
          </JournalButton>
        )}
        {selected && (
          <div className="space-y-4 border-t border-border pt-4">
            <p className="font-medium">
              {selected.entryDate} · {selected.title || "无标题日记"}
            </p>
            <JournalMarkdown content={selected.content} />
            <JournalButton
              primary
              disabled={busy || trashed}
              onClick={() => {
                void restore();
              }}
            >
              恢复此版本
            </JournalButton>
            {trashed && <p className="text-xs text-muted-foreground">先从回收站恢复日记，再选择历史版本。</p>}
          </div>
        )}
      </div>
    </JournalDialog>
  );
}

export function JournalSearchPage() {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const result = useJournalEntries({ search: query });
  const settings = useJournalSettings();
  const entries = result.data?.pages.flatMap((page) => page.entries ?? []) ?? [];
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">搜索日记</h1>
      <p className="text-sm text-muted-foreground">仅搜索未删除日记的标题和正文；结果不展开正文。</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(input.trim());
        }}
        className="flex gap-2"
      >
        <input
          aria-label="日记搜索关键词"
          autoComplete="off"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2"
          placeholder="输入关键词"
        />
        <JournalButton type="submit" primary>
          搜索
        </JournalButton>
      </form>
      <JournalErrorNotice error={result.error} />
      {query &&
        (result.isPending ? (
          <p>正在搜索…</p>
        ) : entries.length ? (
          <EntryList entries={entries} timeZone={settings.data?.timeZone || "UTC"} />
        ) : (
          <p className="text-muted-foreground">没有找到匹配的日记。</p>
        ))}
      {result.hasNextPage && (
        <JournalButton
          onClick={() => {
            void result.fetchNextPage();
          }}
        >
          加载更多
        </JournalButton>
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
  const entries = result.data?.pages.flatMap((page) => page.entries ?? []) ?? [];
  const action = async (kind: "restore" | "purge") => {
    if (!selected) return;
    if (kind === "purge" && !window.confirm("永久删除这篇日记、所有历史及图片？此操作无法在应用内撤销。")) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.action(selected.uid, String(selected.version), kind);
      if (kind === "purge") {
        const draft = (await journalDrafts.list(api.identity.owner)).find((item) => item.uid === selected.uid);
        if (draft) setError("服务器内容已永久删除，本机仍有未提交草稿，请到待恢复草稿中选择另存或放弃。");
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
      <h1 className="text-xl font-semibold">回收站</h1>
      <p className="text-sm text-muted-foreground">日记、历史和图片保留在这里，不会自动清空。</p>
      <JournalErrorNotice error={error || result.error} />
      <EntryList entries={entries} timeZone={settings.data?.timeZone || "UTC"} onSelect={setSelected} />
      {!result.isPending && !entries.length && <p className="text-muted-foreground">回收站为空。</p>}
      {result.hasNextPage && (
        <JournalButton
          onClick={() => {
            void result.fetchNextPage();
          }}
        >
          加载更多
        </JournalButton>
      )}
      {selected && (
        <JournalDialog title={selected.title || "无标题日记"} onClose={() => setSelected(undefined)}>
          <p className="mb-4">所属日期：{selected.entryDate}</p>
          <div className="flex flex-wrap gap-2">
            <Link to={`/journal/entries/${selected.uid}`} className="rounded-lg border border-border px-3 py-2 text-sm">
              查看正文与历史
            </Link>
            <JournalButton
              primary
              disabled={busy}
              onClick={() => {
                void action("restore");
              }}
            >
              恢复日记
            </JournalButton>
            <JournalButton
              danger
              disabled={busy}
              onClick={() => {
                void action("purge");
              }}
            >
              永久删除
            </JournalButton>
          </div>
        </JournalDialog>
      )}
    </div>
  );
}

export function JournalDraftsPage() {
  const { uid } = useParams();
  const api = useJournalAPI();
  const settings = useJournalSettings();
  const result = useQuery({
    queryKey: ["journal", api.identity.owner, "drafts"],
    queryFn: () => journalDrafts.list(api.identity.owner),
    retry: false,
    gcTime: 0,
  });
  const [error, setError] = useState<unknown>();
  const [recovered, setRecovered] = useState<JournalDraft>();
  const navigate = useNavigate();
  const draft = result.data?.find((item) => item.draftId === uid);
  useEffect(() => {
    if (uid && draft && recovered?.draftId !== uid) setRecovered(draft);
  }, [uid, draft, recovered]);
  const activeDraft = recovered?.draftId === uid ? recovered : draft;
  if (uid && activeDraft)
    return (
      <JournalEditor
        key={uid}
        initialDraft={activeDraft}
        timeZone={settings.data?.timeZone || "UTC"}
        onRead={(entry) => navigate(`/journal/entries/${entry}`)}
      />
    );
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">待恢复草稿</h1>
      <p className="text-sm text-muted-foreground">仅此浏览器、当前账号的未提交内容。草稿不会自动过期；保存确认后会移除本地副本。</p>
      <JournalErrorNotice error={error || result.error || (uid && !result.isPending && !draft ? "未找到这份本地草稿。" : undefined)} />
      {result.data?.map((item) => (
        <div key={item.key} className="space-y-3 rounded-lg border border-border p-4">
          <p className="font-medium">{item.fields.title || "无标题日记"}</p>
          <p className="text-xs text-muted-foreground">
            {item.fields.entryDate} · {new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(draftBytes(item) / 1024)} KiB ·{" "}
            {item.images.length} 张本地图片 · {formatTime(new Date(item.modifiedAt).toISOString(), settings.data?.timeZone || "UTC")}
          </p>
          <div className="flex flex-wrap gap-2">
            <JournalButton
              primary
              onClick={async () => {
                try {
                  // Fetch metadata before opening a recovered existing draft; the queue
                  // still uses its original base version so stale text cannot overwrite.
                  if (item.exists && !item.pending) await api.entry(item.uid);
                  setRecovered(item);
                  navigate(`/journal/drafts/${item.draftId}`);
                } catch (failure) {
                  setError(failure);
                  setRecovered(item);
                  navigate(`/journal/drafts/${item.draftId}`);
                }
              }}
            >
              恢复编辑
            </JournalButton>
            <JournalButton
              onClick={() => {
                void exportJournalDraft(item).catch(setError);
              }}
            >
              导出草稿
            </JournalButton>
            <JournalButton
              danger
              disabled={!!item.pending}
              onClick={async () => {
                if (window.confirm("删除这份未提交的本地草稿及图片？服务器日记不受影响。")) {
                  try {
                    await journalDrafts.remove(item.key);
                    await result.refetch();
                  } catch (failure) {
                    setError(failure);
                  }
                }
              }}
            >
              删除本地草稿
            </JournalButton>
          </div>
          {item.pending && <p className="text-xs text-muted-foreground">上次保存结果未知，请恢复编辑并按原请求重试。</p>}
        </div>
      ))}
      {!result.isPending && !result.data?.length && <p className="text-muted-foreground">没有待恢复草稿。</p>}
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
      setMessage("导出已完整接收，已开始下载 ZIP。");
    } catch (failure) {
      setError(failure instanceof Error && failure.name === "AbortError" ? "导出已取消" : failure);
    } finally {
      setController(undefined);
    }
  };
  useEffect(() => () => controller?.abort(), [controller]);
  return (
    <div className="max-w-xl space-y-6">
      <h1 className="text-xl font-semibold">导出日记</h1>
      <p className="text-sm text-muted-foreground">
        ZIP 包含 Markdown、图片与校验清单。默认导出全部未删除日记的当前版本。单次限 ZIP32 范围（约 4 GiB、65,535
        个文件以内）；较大的日记库请按日期分批导出。
      </p>
      <div className="flex flex-wrap gap-4">
        <label className="text-sm">
          开始日期（可空）
          <input
            type="date"
            value={startDate}
            onChange={(event) => setStart(event.target.value)}
            className="mt-2 block rounded-md border border-border bg-background p-2"
          />
        </label>
        <label className="text-sm">
          结束日期（可空）
          <input
            type="date"
            value={endDate}
            onChange={(event) => setEnd(event.target.value)}
            className="mt-2 block rounded-md border border-border bg-background p-2"
          />
        </label>
      </div>
      <div className="space-y-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeHistory} onChange={(event) => setHistory(event.target.checked)} />
          包括历史版本
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeTrash} onChange={(event) => setTrash(event.target.checked)} />
          包括回收站
        </label>
      </div>
      <JournalErrorNotice error={error} />
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      <div className="flex gap-2">
        <JournalButton
          primary
          disabled={!!controller}
          onClick={() => {
            void run();
          }}
        >
          {controller ? "正在生成和接收 ZIP…" : "导出 ZIP"}
        </JournalButton>
        {controller && <JournalButton onClick={() => controller.abort()}>取消</JournalButton>}
      </div>
      <div className="space-y-3 border-t border-border pt-6">
        <h2 className="font-semibold">日记时区</h2>
        <p className="text-sm text-muted-foreground">
          当前：{settings.data?.timeZone || "加载中…"}。更改只影响“今天”和时间显示，不改变已有日记的所属日期。
        </p>
        <div className="flex gap-2">
          <input
            aria-label="日记 IANA 时区"
            placeholder="例如 Asia/Shanghai"
            value={timeZone}
            onChange={(event) => setTimeZone(event.target.value)}
            className="min-w-0 flex-1 rounded-lg border border-border bg-background p-2"
          />
          <JournalButton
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
          </JournalButton>
        </div>
      </div>
    </div>
  );
}
