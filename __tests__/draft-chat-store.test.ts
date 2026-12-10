import {
  __resetDraftChatStore,
  closeDraftScreen,
  getStartedDraft,
  openDraftScreen,
  setStartedDraft,
} from '../src/draft-chat-store';

beforeEach(() => __resetDraftChatStore());

describe('draft-chat-store', () => {
  it('starts empty', () => {
    expect(getStartedDraft()).toBeNull();
  });

  it('publishes the session a /chat/new screen minted', () => {
    const screen = {};
    openDraftScreen(screen);
    setStartedDraft(screen, 's-1');
    expect(getStartedDraft()).toBe('s-1');
  });

  it('a stale unmount cannot clear a newer draft', () => {
    const older = {};
    const newer = {};
    openDraftScreen(older);
    setStartedDraft(older, 's-1');
    openDraftScreen(newer);
    setStartedDraft(newer, 's-2');
    closeDraftScreen(older);
    expect(getStartedDraft()).toBe('s-2');
    closeDraftScreen(newer);
    expect(getStartedDraft()).toBeNull();
  });

  it("a fresh screen on top hides the draft underneath until it closes", () => {
    const under = {};
    const top = {};
    openDraftScreen(under);
    setStartedDraft(under, 's-1');
    openDraftScreen(top);
    expect(getStartedDraft()).toBeNull();
    closeDraftScreen(top);
    expect(getStartedDraft()).toBe('s-1');
  });

  it('a session created after its screen closed is not published', () => {
    const screen = {};
    openDraftScreen(screen);
    closeDraftScreen(screen);
    setStartedDraft(screen, 's-late');
    expect(getStartedDraft()).toBeNull();
  });
});
