export const JOURNAL_TOKEN_KEY = "memos_access_token";

export class JournalError extends Error {
  constructor(
    message: string,
    public kind: "conflict" | "identity" | "network" | "invalid" = "network",
  ) {
    super(message);
  }
}

export function tokenSubject(token: string | null): string | null {
  try {
    if (!token) return null;
    const part = token.split(".")[1];
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { sub?: string };
    return typeof claims.sub === "string" && claims.sub ? claims.sub : null;
  } catch {
    return null;
  }
}

export function storedJournalOwner(): string | null {
  try {
    return tokenSubject(localStorage.getItem(JOURNAL_TOKEN_KEY));
  } catch {
    return null;
  }
}

// A boundary is permanently frozen on identity loss/change. Only an explicit new
// session mounts a new boundary; an old cached JWT cannot unfreeze this one.
export class JournalIdentity {
  frozen = false;
  private controllers = new Set<AbortController>();
  private listeners = new Set<() => void>();
  constructor(readonly owner: string) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  freeze = () => {
    if (this.frozen) return;
    this.frozen = true;
    for (const controller of this.controllers) controller.abort();
    for (const listener of this.listeners) listener();
  };
  assert = () => {
    if (this.frozen || storedJournalOwner() !== this.owner) {
      this.freeze();
      throw new JournalError("登录身份已变化，记录已暂停。请重新登录原账号恢复本机内容。", "identity");
    }
  };
  controller(): AbortController {
    this.assert();
    const controller = new AbortController();
    this.controllers.add(controller);
    return controller;
  }
  release(controller: AbortController): void {
    this.controllers.delete(controller);
  }
}
