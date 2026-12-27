import { type JournalDraft, recoverySignature } from "./types";

const DATABASE = "memos-journal-recovery";
const STORE = "drafts";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("无法打开本地本机内容存储"));
    request.onblocked = () => reject(new Error("本地本机内容存储被其他页面占用"));
  });
}

async function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    transaction.oncomplete = () => {
      database.close();
      resolve(request.result);
    };
    transaction.onerror = transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("本地本机内容写入失败"));
    };
  });
}

export const journalDrafts = {
  async removeIfUnchanged(key: string, signature: string, entry: Pick<JournalDraft, "owner" | "uid">): Promise<JournalDraft["source"]> {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      let parent: JournalDraft["source"];
      const transaction = database.transaction(STORE, "readwrite");
      const store = transaction.objectStore(STORE);
      const request = store.get(key);
      request.onsuccess = () => {
        const current = request.result as JournalDraft | undefined;
        if (current?.owner !== entry.owner || current.uid !== entry.uid || recoverySignature(current) !== signature) return;
        parent = current.source;
        store.delete(key);
      };
      transaction.oncomplete = () => {
        database.close();
        resolve(parent);
      };
      transaction.onerror = transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    });
  },
  async put(draft: JournalDraft): Promise<void> {
    await transact("readwrite", (store) => store.put(draft));
  },
  async remove(key: string): Promise<void> {
    await transact("readwrite", (store) => store.delete(key));
  },
  get(key: string): Promise<JournalDraft | undefined> {
    return transact("readonly", (store) => store.get(key));
  },
  async list(owner: string): Promise<JournalDraft[]> {
    const drafts = await transact<JournalDraft[]>("readonly", (store) => store.getAll());
    return drafts
      .filter((draft) => draft.owner === owner && draft.key.startsWith(`${window.location.origin}|`))
      .map((draft) => ({ ...draft, draftId: draft.draftId || draft.uid }))
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  },
};

export function draftBytes(draft: JournalDraft): number {
  return new Blob([JSON.stringify(draft.fields)]).size + draft.images.reduce((sum, image) => sum + image.blob.size, 0);
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Recovery exports keep image bytes together with the text, even without a server connection.
export async function exportJournalDraft(draft: JournalDraft): Promise<void> {
  const images = await Promise.all(
    draft.images.map(async (image) => ({
      uid: image.uid,
      name: image.name,
      type: image.blob.type,
      data: await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(image.blob);
      }),
    })),
  );
  downloadBlob(
    new Blob([JSON.stringify({ format: "memos-journal-draft-v1", ...draft, images }, null, 2)], { type: "application/json" }),
    `journal-draft-${draft.uid}.json`,
  );
  downloadBlob(
    new Blob([`# ${draft.fields.title || draft.fields.entryDate}\n\n${draft.fields.content}\n`], { type: "text/markdown" }),
    `${draft.fields.entryDate}-${draft.uid}.md`,
  );
}
