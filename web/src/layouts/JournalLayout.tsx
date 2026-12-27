import { useEffect, useState } from "react";
import { Outlet } from "react-router-dom";

export default function JournalLayout() {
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
      <Outlet context={search} />
    </section>
  );
}
