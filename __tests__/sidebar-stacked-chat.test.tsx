// The root route can open over a chat that is still mounted: the bare deep link
// (hermesmobileapp://) pushes "/", which restores the connection and replaces itself with a fresh
// /chat/new. Two chat screens are then on the stack, and the one underneath still holds the session
// it minted. The sidebar must judge "already on screen" by the chat on top.
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { useEffect } from 'react';
import { Text } from 'react-native';
import { Sidebar } from '../src/components/sidebar';
import {
  __resetDraftChatStore,
  closeDraftScreen,
  openDraftScreen,
  setStartedDraft,
} from '../src/draft-chat-store';

jest.mock('../src/components/icon', () => ({ Icon: () => null }));
jest.mock('expo-haptics', () => ({ impactAsync: jest.fn(async () => {}), ImpactFeedbackStyle: { Light: 'light' } }));
jest.mock('../src/connection', () => ({
  withAuthRetry: jest.fn((fn: (r: unknown) => Promise<unknown>) =>
    fn({
      listSessions: async () => ({
        sessions: [
          { id: 's-draft', title: 'Ping test', preview: null, started_at: 1, last_active: 2, message_count: 2 },
        ],
        total: 1,
      }),
      get: async () => {
        throw new Error('not in this test');
      },
    }),
  ),
}));

/** The newest chat screen's "first message sent": it mints its session. */
let sendFirstMessage: (sessionId: string) => void;

function ChatStub() {
  const { id } = useLocalSearchParams<{ id: string }>();
  useEffect(() => {
    const self = {};
    openDraftScreen(self);
    sendFirstMessage = (sessionId) => setStartedDraft(self, sessionId);
    return () => closeDraftScreen(self);
  }, []);
  return <Text>{`chat:${id}`}</Text>;
}

/** The connect screen with a saved connection: straight to a new chat. */
function RootStub() {
  useEffect(() => router.replace('/chat/new'), []);
  return null;
}

beforeEach(() => __resetDraftChatStore());

test('after the root route opens over a started chat, its Recents row still opens it', async () => {
  const rendered = renderRouter(
    {
      _layout: () => (
        <>
          <Stack />
          <Sidebar open width={300} />
        </>
      ),
      index: RootStub,
      'chat/[id]': ChatStub,
    },
    { initialUrl: '/chat/new' },
  );
  await rendered;
  await screen.findByText('Ping test'); // recents loaded
  await act(async () => sendFirstMessage('s-draft'));

  await act(async () => router.push('/'));
  expect(rendered.getPathname()).toBe('/chat/new');

  await act(async () => fireEvent.press(screen.getByText('Ping test')));
  expect(rendered.getPathname()).toBe('/chat/s-draft');
});
