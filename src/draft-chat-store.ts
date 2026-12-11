// src/draft-chat-store.ts — the session a /chat/new screen lazily minted, so the sidebar can
// tell a started new chat from an empty draft (see lib/chat-route). Read at tap time only, so
// there are no subscribers. Each chat screen opens an entry on mount, sets its session on
// session.create and closes the entry on unmount.
//
// More than one chat screen can be mounted (opening the root route over a chat stacks a fresh
// /chat/new on it), so the answer is the most recently mounted screen's: the one on top. A
// session minted by a screen underneath is not what the user is looking at.

// Insertion order = mount order. null = that screen has not started a session.
const screens = new Map<object, string | null>();

export function openDraftScreen(screen: object): void {
  screens.set(screen, null);
}

/** Ignored once the screen has closed: a create that resolves late publishes nothing. */
export function setStartedDraft(screen: object, sessionId: string): void {
  if (screens.has(screen)) screens.set(screen, sessionId);
}

export function closeDraftScreen(screen: object): void {
  screens.delete(screen);
}

/** The session the chat screen on top minted, or null. */
export function getStartedDraft(): string | null {
  let top: string | null = null;
  for (const sessionId of screens.values()) top = sessionId;
  return top;
}

/** Test-only: reset module state between cases. */
export function __resetDraftChatStore(): void {
  screens.clear();
}
