export interface JournalSummary {
  uid: string;
  entryDate: string;
  title: string;
  version: string;
  createTime?: string;
  updateTime?: string;
  deleteTime?: string;
  imageCount: number;
}

export interface JournalEntry {
  metadata: JournalSummary;
  content: string;
  attachmentUids: string[];
}

export interface JournalRevision {
  uid: string;
  entryUid: string;
  sourceVersion: string;
  entryDate: string;
  title: string;
  content: string;
  attachmentUids: string[];
  reason: string;
  createTime?: string;
}

export interface JournalFields {
  entryDate: string;
  title: string;
  content: string;
}

export interface JournalImageDraft {
  uid: string;
  name: string;
  blob: Blob;
  requestId: string;
  uploaded: boolean;
}

export interface JournalPendingSave {
  requestId: string;
  fields: JournalFields;
  expectedVersion: string;
  create: boolean;
  checkpoint: boolean;
  checkpointOnly?: boolean;
}

export interface JournalDraft {
  key: string;
  draftId: string;
  owner: string;
  uid: string;
  fields: JournalFields;
  version: string;
  exists: boolean;
  savedFingerprint: string;
  images: JournalImageDraft[];
  pending?: JournalPendingSave;
  conflictReason?: string;
  modifiedAt: number;
  source?: { key: string; signature: string };
}

export interface JournalMutationResult {
  uid: string;
  version: string;
  trashed?: boolean;
  purged?: boolean;
}

export function journalDraftKey(owner: string, uid: string, draftId: string): string {
  return `${window.location.origin}|${owner}|${uid}|${draftId}`;
}

export function recoverySignature(draft: JournalDraft): string {
  return JSON.stringify([
    draft.uid,
    draft.fields,
    draft.version,
    draft.pending,
    draft.images.map((image) => [image.uid, image.uploaded]),
    draft.modifiedAt,
  ]);
}

export function forkJournalDraft(source: JournalDraft): JournalDraft {
  const draftId = crypto.randomUUID();
  return {
    ...source,
    fields: { ...source.fields },
    images: source.images.map((image) => ({ ...image })),
    draftId,
    pending: source.pending ? { ...source.pending, fields: { ...source.pending.fields } } : undefined,
    key: journalDraftKey(source.owner, source.uid, draftId),
    source: { key: source.key, signature: recoverySignature(source) },
  };
}

export function fingerprint(fields: JournalFields): string {
  return JSON.stringify([fields.entryDate, fields.title, fields.content]);
}

export function attachmentUids(content: string): string[] {
  return [...new Set(Array.from(content.matchAll(/journal-attachment:([a-f\d-]{36})/gi), (match) => match[1]))];
}

export function journalToday(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function newJournalDraft(owner: string, entryDate: string, entry?: JournalEntry): JournalDraft {
  const uid = entry?.metadata.uid ?? crypto.randomUUID();
  const draftId = crypto.randomUUID();
  const fields = { entryDate: entry?.metadata.entryDate ?? entryDate, title: entry?.metadata.title ?? "", content: entry?.content ?? "" };
  return {
    key: journalDraftKey(owner, uid, draftId),
    draftId,
    owner,
    uid,
    fields,
    version: entry?.metadata.version ?? "0",
    exists: !!entry,
    savedFingerprint: fingerprint(fields),
    images: [],
    modifiedAt: Date.now(),
  };
}
