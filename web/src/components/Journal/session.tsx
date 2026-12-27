import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@usememos/ui";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { JournalAPI } from "./api";
import { JOURNAL_TOKEN_KEY, JournalIdentity, storedJournalOwner, tokenSubject } from "./identity";

const JournalSession = createContext<JournalAPI | null>(null);

export function JournalSessionBoundary({ children }: { children: ReactNode }) {
  const [owner] = useState(storedJournalOwner);
  const api = useMemo(() => new JournalAPI(new JournalIdentity(owner ?? "")), [owner]);
  const frozen = useSyncExternalStore(api.identity.subscribe, () => api.identity.frozen);
  const queries = useQueryClient();

  useEffect(() => {
    const check = () => {
      if (!owner || storedJournalOwner() !== owner) api.identity.freeze();
    };
    const storage = (event: StorageEvent) => {
      if (event.key === JOURNAL_TOKEN_KEY || event.key === null) check();
    };
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel("memos_token_sync");
      channel.onmessage = (event: MessageEvent<{ token?: string }>) => {
        if (tokenSubject(event.data?.token ?? null) !== owner) api.identity.freeze();
      };
    } catch {
      /* Storage events and focus checks remain available. */
    }
    const unsubscribe = api.identity.subscribe(() => {
      void queries.cancelQueries({ queryKey: ["journal", owner] });
      queries.removeQueries({ queryKey: ["journal", owner] });
    });
    // localStorage writes in the same document do not emit a storage event.
    const timer = setInterval(check, 500);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      clearInterval(timer);
      channel?.close();
      unsubscribe();
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      void queries.cancelQueries({ queryKey: ["journal", owner] });
      queries.removeQueries({ queryKey: ["journal", owner] });
    };
  }, [api, owner, queries]);

  if (!owner || frozen)
    return (
      <div className="mx-auto max-w-lg p-8 space-y-4" role="alert">
        <h1 className="mu-heading font-medium">记录已暂停</h1>
        <p>登录身份已变化。正文与图片已隐藏，未同步内容已保留在原账号的本机副本中。</p>
        <p>重新登录原账号后，再进入记录继续同步。</p>
        <Link className="text-mu-accent underline" to="/auth">
          前往登录
        </Link>
        <Button variant="ghost" className="ml-4" onClick={() => window.location.reload()}>
          重新确认当前登录
        </Button>
      </div>
    );
  return <JournalSession.Provider value={api}>{children}</JournalSession.Provider>;
}

export function useJournalAPI(): JournalAPI {
  const api = useContext(JournalSession);
  if (!api) throw new Error("记录需要登录会话");
  return api;
}
