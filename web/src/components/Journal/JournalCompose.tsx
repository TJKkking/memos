import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { useLocation, useMatch, useNavigate } from "react-router-dom";
import { useJournalSettings } from "@/hooks/useJournalQueries";
import { journalDrafts } from "./drafts";
import { requestJournalLeave } from "./leave-guard";
import { useJournalAPI } from "./session";
import { type JournalDraft, journalToday, newJournalDraft } from "./types";

type Compose = { create: () => Promise<void>; disabled: boolean; error?: unknown };
const JournalCompose = createContext<Compose | null>(null);

// Only the authenticated journal branch owns this action. The sidebar and
// page share one in-flight creation, including while the mobile drawer closes.
export function JournalComposeProvider({ children }: { children: ReactNode }) {
  const { identity } = useJournalAPI();
  const { data: settings } = useJournalSettings();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const { key } = useLocation();
  const date = useMatch("/journal/day/:date")?.params.date;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<unknown>();
  const currentKey = useRef<string | undefined>(key);
  useEffect(() => {
    currentKey.current = key;
    setError(undefined);
    return () => {
      currentKey.current = undefined;
    };
  }, [key]);

  const disabled = creating || (!date && !settings?.timeZone);
  const create = async () => {
    if (disabled || currentKey.current !== key) return;
    setCreating(true);
    setError(undefined);
    try {
      if (!(await requestJournalLeave()) || currentKey.current !== key) return;
      identity.assert();
      const entryDate = date ?? (settings?.timeZone && journalToday(settings.timeZone));
      if (!entryDate) return;
      const draft = newJournalDraft(identity.owner, entryDate);
      await journalDrafts.put(draft);
      // Prime the drafts page so it never requests an unsaved entry.
      const draftKey = ["journal", identity.owner, "drafts"];
      await queries.cancelQueries({ queryKey: draftKey });
      if (currentKey.current !== key) return;
      identity.assert();
      queries.setQueryData<JournalDraft[]>(draftKey, (previous) => [draft, ...(previous ?? []).filter((item) => item.key !== draft.key)]);
      navigate(`/journal/drafts/${draft.draftId}`, { state: { entryUid: draft.uid } });
    } catch (failure) {
      if (currentKey.current === key) setError(failure);
    } finally {
      setCreating(false);
    }
  };

  return <JournalCompose.Provider value={{ create, disabled, error }}>{children}</JournalCompose.Provider>;
}

export function useJournalCompose() {
  const compose = useContext(JournalCompose);
  if (!compose) throw new Error("记录需要登录会话");
  return compose;
}
