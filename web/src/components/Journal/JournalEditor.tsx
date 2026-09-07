import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useBlocker, useNavigate } from "react-router-dom";
import { FormattingToolbar } from "@/components/MemoEditor/Toolbar/FormattingToolbar";
import type { EditorController } from "@/components/MemoEditor/types/editorController";
import { useRefreshJournal } from "@/hooks/useJournalQueries";
import { exportJournalDraft, journalDrafts } from "./drafts";
import { JournalCodeMirror } from "./JournalCodeMirror";
import { JournalMarkdown } from "./JournalMarkdown";
import { registerJournalLeaveGuard } from "./leave-guard";
import { journalSync } from "./runtime";
import { copyJournalDraft } from "./save-queue";
import { useJournalAPI } from "./session";
import { type JournalDraft, type JournalEntry, journalToday } from "./types";
import { JournalButton, JournalDialog, JournalErrorNotice } from "./ui";

const statusText = {
  saved: "已同步",
  dirty: "正在保存…",
  saving: "正在同步…",
  uploading: "正在上传图片…",
  error: "等待同步",
  conflict: "有其他版本待处理",
  paused: "请登录后继续同步",
};

export function JournalEditor({
  initialDraft,
  timeZone,
  onRead,
}: {
  initialDraft: JournalDraft;
  timeZone: string;
  onRead?: (uid: string) => void;
}) {
  const api = useJournalAPI();
  const [queue] = useState(() => journalSync.acquire(initialDraft, api));
  const state = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const { draft } = state;
  const controller = useRef<EditorController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState(false);
  const [notice, setNotice] = useState<unknown>();
  const [server, setServer] = useState<JournalEntry>();
  const [busy, setBusy] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const leaveResolve = useRef<((leave: boolean) => void) | undefined>(undefined);
  const allowed = useRef(false);
  const navigate = useNavigate();
  const refresh = useRefreshJournal();
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => !allowed.current && !queue.canLeave && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    const unregister = registerJournalLeaveGuard(async () => {
      await queue.persistNow();
      if (queue.canLeave) return true;
      return new Promise<boolean>((resolve) => {
        leaveResolve.current = resolve;
        setLeaveOpen(true);
      });
    });
    const close = (event: BeforeUnloadEvent) => {
      if (!queue.canLeave) {
        void queue.persistNow();
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const online = () => {
      if (queue.snapshot().status !== "conflict") void queue.flush();
    };
    const focus = async () => {
      const current = queue.snapshot().draft;
      if (!current.exists || api.identity.frozen) return;
      if (current.pending) {
        await queue.flush();
        return;
      }
      try {
        const latest = await api.entry(current.uid);
        if (latest.metadata.deleteTime || String(latest.metadata.version) !== queue.snapshot().draft.version) {
          queue.conflict("服务器上的版本已变化。请查看服务器版本，再选择另存或条件替换。");
        }
      } catch {
        /* The next save displays transport errors without discarding edits. */
      }
    };
    window.addEventListener("beforeunload", close);
    window.addEventListener("online", online);
    window.addEventListener("focus", focus);
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void queue.flush(true);
      }
    };
    window.addEventListener("keydown", key);
    if (queue.dirty) queue.schedule();
    return () => {
      unregister();
      journalSync.release(queue);
      window.removeEventListener("beforeunload", close);
      window.removeEventListener("online", online);
      window.removeEventListener("focus", focus);
      window.removeEventListener("keydown", key);
    };
  }, [api, queue]);

  useEffect(() => {
    if (blocker.state === "blocked") {
      void queue.persistNow().then(() => {
        if (queue.canLeave) blocker.proceed();
        else setLeaveOpen(true);
      });
    }
  }, [blocker.state, queue]);

  useEffect(() => {
    if (state.status === "saved" && draft.exists) void refresh();
  }, [state.status, draft.exists]);

  const completeLeave = (leave: boolean) => {
    setLeaveOpen(false);
    if (leave) allowed.current = true;
    leaveResolve.current?.(leave);
    leaveResolve.current = undefined;
    if (blocker.state === "blocked") {
      if (leave) blocker.proceed();
      else blocker.reset();
    }
  };
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setNotice(undefined);
    try {
      await work();
    } catch (error) {
      setNotice(error);
    } finally {
      setBusy(false);
    }
  };
  const files = (selected: File[]) => {
    try {
      const markdown = queue.addImages(selected);
      if (controller.current) controller.current.insertMarkdown(markdown);
      else queue.edit({ ...queue.snapshot().draft.fields, content: `${queue.snapshot().draft.fields.content}\n\n${markdown}` });
    } catch (error) {
      setNotice(error);
    }
  };
  const copy = () =>
    perform(async () => {
      const copied = await copyJournalDraft(queue.snapshot().draft, api);
      await journalDrafts.put(copied);
      allowed.current = true;
      navigate(`/journal/drafts/${copied.draftId}`);
    });
  const readServer = () =>
    perform(async () => {
      setServer(await api.entry(draft.uid));
    });
  const imagePending = draft.images.filter((image) => !image.uploaded).length;
  const today = journalToday(timeZone);

  return (
    <section className="space-y-4" aria-label="记录编辑器">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{draft.exists ? "编辑记录" : "新记录"}</h2>
        <div className="flex gap-2">
          <JournalButton onClick={() => setPreview(!preview)}>{preview ? "继续编辑" : "预览"}</JournalButton>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm">
          所属日期{" "}
          <input
            type="date"
            required
            value={draft.fields.entryDate}
            className="ml-2 rounded-md border border-border bg-background p-2"
            onChange={(event) => queue.edit({ ...draft.fields, entryDate: event.target.value })}
          />
        </label>
        <span className="text-xs text-muted-foreground">{timeZone}</span>
        {draft.fields.entryDate !== today && (
          <JournalButton onClick={() => queue.edit({ ...draft.fields, entryDate: today })}>将本篇日期改为今天</JournalButton>
        )}
      </div>
      <input
        aria-label="记录标题（可选）"
        placeholder="标题（可选）"
        value={draft.fields.title}
        onChange={(event) => queue.edit({ ...draft.fields, title: Array.from(event.target.value).slice(0, 120).join("") })}
        className="w-full border-b border-border bg-transparent py-3 text-xl outline-none focus:border-primary"
      />
      <div className="rounded-xl border border-border p-3 sm:p-4">
        {preview ? (
          <JournalMarkdown content={draft.fields.content} images={draft.images} />
        ) : (
          <>
            <FormattingToolbar controllerRef={controller} />
            <JournalCodeMirror
              content={draft.fields.content}
              onChange={(content) => queue.edit({ ...queue.snapshot().draft.fields, content })}
              onFiles={files}
              onSave={() => {
                void queue.flush(true);
              }}
              controllerRef={controller}
            />
          </>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <JournalButton onClick={() => input.current?.click()}>添加图片</JournalButton>
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            multiple
            hidden
            onChange={(event) => {
              files(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
          <span className="text-xs text-muted-foreground">自动保存 · 支持粘贴、拖拽图片</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm" aria-live="polite">
        <span>
          {!queue.dirty && !draft.exists
            ? "自动保存"
            : queue.dirty && queue.canLeave && ["dirty", "error"].includes(state.status)
              ? "已保存在本机，等待同步"
              : state.status === "saved" && queue.dirty
                ? "正在保存…"
                : statusText[state.status]}
          {imagePending > 0 && ` · ${imagePending} 张图片待上传`}
        </span>
        <span className="text-muted-foreground">{Array.from(draft.fields.content).length.toLocaleString()} 字符</span>
      </div>
      <JournalErrorNotice error={notice || state.storageError || state.error} />
      {(state.status === "error" || state.storageError) && (
        <div className="flex flex-wrap gap-2">
          <JournalButton
            onClick={() => {
              void queue.flush(true);
            }}
          >
            重试同步
          </JournalButton>
          <JournalButton
            onClick={() => {
              void perform(() => exportJournalDraft(queue.snapshot().draft));
            }}
          >
            导出本机内容
          </JournalButton>
        </div>
      )}
      {state.status === "conflict" && (
        <div className="space-y-3 rounded-xl border border-amber-500/40 p-4">
          <p className="text-sm">本地文字完整保留。不会自动合并或覆盖其他页面的改动。</p>
          <div className="flex flex-wrap gap-2">
            <JournalButton
              disabled={busy}
              onClick={() => {
                void readServer();
              }}
            >
              查看服务器版本
            </JournalButton>
            <JournalButton
              disabled={busy}
              onClick={() => {
                void copy();
              }}
            >
              将本地内容另存为新篇
            </JournalButton>
            <JournalButton
              onClick={() => {
                void perform(() => exportJournalDraft(draft));
              }}
            >
              导出本机内容
            </JournalButton>
          </div>
          {server && (
            <div className="space-y-3 rounded-lg bg-muted/40 p-3">
              <p className="text-sm font-medium">
                服务器版本 {server.metadata.version} · {server.metadata.entryDate} · {server.metadata.title || "无标题记录"}
              </p>
              <JournalMarkdown content={server.content} />
              <div className="flex flex-wrap gap-2">
                <JournalButton
                  disabled={busy || !!server.metadata.deleteTime}
                  onClick={() => {
                    if (window.confirm("用当前本地内容替换刚看到的服务器版本？服务器若再次变化，仍会拒绝覆盖。")) {
                      queue.rebase(String(server.metadata.version));
                      setServer(undefined);
                      void queue.flush(true);
                    }
                  }}
                >
                  使用本机版本
                </JournalButton>
                <JournalButton
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm("放弃未提交的本地改动，打开服务器版本？"))
                      void perform(async () => {
                        await queue.discard();
                        allowed.current = true;
                        navigate(`/journal/entries/${draft.uid}`);
                        onRead?.(draft.uid);
                      });
                  }}
                >
                  采用服务器版本
                </JournalButton>
              </div>
            </div>
          )}
        </div>
      )}
      {leaveOpen && (
        <JournalDialog title="内容尚未安全保存" onClose={() => completeLeave(false)}>
          <p className="mb-4 text-sm">本机保存未完成。请重试保存，或导出内容后离开。</p>
          <JournalErrorNotice error={notice || state.error} />
          <div className="mt-4 flex flex-wrap gap-2">
            <JournalButton
              primary
              disabled={busy}
              onClick={() => {
                void perform(async () => {
                  if ((await queue.flush(true)) && !queue.dirty) completeLeave(true);
                });
              }}
            >
              重试保存
            </JournalButton>
            <JournalButton
              disabled={busy}
              onClick={() => {
                void perform(async () => {
                  await exportJournalDraft(queue.snapshot().draft);
                  await queue.persistNow();
                  completeLeave(true);
                });
              }}
            >
              导出后离开
            </JournalButton>
            <JournalButton
              disabled={busy || !!state.storageError}
              onClick={() => {
                void perform(async () => {
                  await queue.persistNow();
                  if (queue.canLeave) completeLeave(true);
                });
              }}
            >
              重试本机保存
            </JournalButton>
            <JournalButton
              danger
              disabled={busy || !!draft.pending}
              onClick={() => {
                if (window.confirm("确定放弃未保存的文字和图片？"))
                  void perform(async () => {
                    await queue.discard();
                    completeLeave(true);
                  });
              }}
            >
              放弃未保存内容
            </JournalButton>
          </div>
          {!!draft.pending && <p className="mt-3 text-xs text-muted-foreground">有结果未知的请求，需要在原账号下核对后才能放弃。</p>}
        </JournalDialog>
      )}
    </section>
  );
}
