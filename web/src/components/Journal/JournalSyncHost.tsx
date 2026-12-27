import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { storedJournalOwner } from "./identity";
import { journalSync } from "./runtime";

// App routes never own a save's lifetime.
export function JournalSyncHost() {
  const queries = useQueryClient();
  const { currentUser, isIdentityInitialized } = useAuth();
  useEffect(
    () =>
      journalSync.start((owner) => {
        void queries.invalidateQueries({ queryKey: ["journal", owner] });
      }),
    [queries],
  );
  useEffect(() => {
    if (!isIdentityInitialized) return;
    journalSync.checkIdentity();
    const owner = storedJournalOwner();
    if (currentUser && owner) void journalSync.recover(owner);
  }, [currentUser, isIdentityInitialized]);
  return null;
}
