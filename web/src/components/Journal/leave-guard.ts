let guard: (() => Promise<boolean>) | undefined;

// This is a Journal-only pre-exit hook. It does not alter token or logout semantics.
export function registerJournalLeaveGuard(callback: () => Promise<boolean>): () => void {
  guard = callback;
  return () => {
    if (guard === callback) guard = undefined;
  };
}

export async function requestJournalLeave(): Promise<boolean> {
  return guard ? guard() : true;
}
