import { useEffect, useState } from "react";
import { Outlet } from "react-router-dom";
import { useJournalCompose } from "@/components/Journal/JournalCompose";
import { JournalErrorNotice } from "@/components/Journal/ui";

export default function JournalLayout() {
  const { error } = useJournalCompose();
  // Keep private search text out of URLs and browser history.
  const search = useState("");
  useEffect(() => {
    const previous = document.title;
    document.title = "记录 · Memos";
    return () => {
      document.title = previous;
    };
  }, []);
  return (
    <section className="mx-auto w-full min-w-0 max-w-4xl px-4 py-5 sm:px-8 md:py-8">
      <JournalErrorNotice error={error} />
      <Outlet context={search} />
    </section>
  );
}
