import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useJournalAPI } from "@/components/Journal/session";

export function useJournalSettings() {
  const api = useJournalAPI();
  return useQuery({
    queryKey: ["journal", api.identity.owner, "settings"],
    queryFn: async () => {
      const settings = await api.settings();
      return settings.timeZone ? settings : api.setTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    },
    retry: false,
    gcTime: 0,
  });
}

export function useJournalEntries(options: { date?: string; startDate?: string; endDate?: string; trashed?: boolean; search?: string }) {
  const api = useJournalAPI();
  return useInfiniteQuery({
    queryKey: ["journal", api.identity.owner, "entries", options],
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      options.search !== undefined
        ? api.search(options.search, pageParam)
        : api.list({
            startDate: options.date ?? options.startDate,
            endDate: options.date ?? options.endDate,
            trashed: options.trashed,
            pageToken: pageParam,
          }),
    getNextPageParam: (page) => page.nextPageToken || undefined,
    enabled: options.search === undefined || !!options.search.trim(),
    retry: false,
    // Keep paginated summaries for back navigation. The session boundary purges
    // owner-scoped queries on exit or identity change. Bodies still expire on unmount.
    gcTime: 5 * 60_000,
  });
}

export function useJournalEntry(uid: string) {
  const api = useJournalAPI();
  return useQuery({
    queryKey: ["journal", api.identity.owner, "entry", uid],
    queryFn: () => api.entry(uid),
    enabled: !!uid,
    retry: false,
    gcTime: 0,
  });
}

export function useJournalDates(start: string, end: string) {
  const api = useJournalAPI();
  return useQuery({
    queryKey: ["journal", api.identity.owner, "dates", start, end],
    queryFn: () => api.dates(start, end),
    retry: false,
    gcTime: 0,
  });
}

export function useJournalRevisions(uid: string) {
  const api = useJournalAPI();
  return useInfiniteQuery({
    queryKey: ["journal", api.identity.owner, "revisions", uid],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api.revisions(uid, pageParam),
    getNextPageParam: (page) => page.nextPageToken || undefined,
    retry: false,
    gcTime: 0,
  });
}

export function useRefreshJournal() {
  const api = useJournalAPI();
  const queries = useQueryClient();
  return () => queries.invalidateQueries({ queryKey: ["journal", api.identity.owner] });
}
