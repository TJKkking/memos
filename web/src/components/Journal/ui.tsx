import { Dialog } from "@usememos/ui";
import type { CSSProperties, ReactNode } from "react";

export function JournalErrorNotice({ error }: { error: unknown }) {
  return error ? (
    <p role="alert" className="rounded-mu-md border border-mu-danger/25 bg-mu-danger/5 px-4 py-3 mu-body text-mu-danger">
      {error instanceof Error ? error.message : String(error)}
    </p>
  ) : null;
}

export function JournalDialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Popup closeLabel="关闭" style={{ "--mu-dialog-width": "42rem" } as CSSProperties}>
        <Dialog.Title>{title}</Dialog.Title>
        {children}
      </Dialog.Popup>
    </Dialog.Root>
  );
}
