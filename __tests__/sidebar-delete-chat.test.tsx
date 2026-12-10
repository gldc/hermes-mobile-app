// Deleting a chat from the sidebar. If it is the one on screen, the screen must not keep showing
// a chat the gateway no longer has (a send there only answers "This chat no longer exists").
import { Stack, useLocalSearchParams } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { useEffect } from 'react';
import { Alert, Text, type AlertButton } from 'react-native';
import { Sidebar } from '../src/components/sidebar';
import {
  __resetDraftChatStore,
  closeDraftScreen,
  openDraftScreen,
  setStartedDraft,
} from '../src/draft-chat-store';

jest.mock('../src/components/icon', () => ({ Icon: () => null }));
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success' },
}));
jest.mock('../src/api/sessions', () => ({
  ...jest.requireActual('../src/api/sessions'),
  deleteSession: jest.fn(async () => {}),
}));
jest.mock('../src/connection', () => ({
  withAuthRetry: jest.fn((fn: (r: unknown) => Promise<unknown>) =>
    fn({
      listSessions: async () => ({
        sessions: [
          { id: 's-open', title: 'Open chat', preview: null, started_at: 1, last_active: 2, message_count: 2 },
          { id: 's-other', title: 'Other chat', preview: null, started_at: 1, last_active: 1, message_count: 2 },
        ],
        total: 2,
      }),
      get: async () => {
        throw new Error('not in this test');
      },
    }),
  ),
}));

// A fresh chat on /chat/new → /chat/new is only observable as a new mount.
let mounts = 0;
let sendFirstMessage: (sessionId: string) => void;
function ChatStub() {
  const { id } = useLocalSearchParams<{ id: string }>();
  useEffect(() => {
    mounts++;
    const self = {};
    openDraftScreen(self);
    sendFirstMessage = (sessionId) => setStartedDraft(self, sessionId);
    return () => closeDraftScreen(self);
  }, []);
  return (
    <>
      <Text>{`chat:${id}`}</Text>
      <Sidebar open width={300} />
    </>
  );
}

let pathname: () => string;
async function openChat(url: string) {
  const rendered = renderRouter(
    { _layout: () => <Stack />, index: () => null, 'chat/[id]': ChatStub },
    { initialUrl: url },
  );
  pathname = () => rendered.getPathname();
  await rendered;
  await screen.findByText('Open chat');
}

async function deleteChat(title: string) {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await fireEvent.press(screen.getByLabelText(`Delete conversation: ${title}`, { includeHiddenElements: true }));
  const buttons = alert.mock.calls.at(-1)?.[2] as AlertButton[];
  await act(async () => buttons.find((b) => b.text === 'Delete')?.onPress?.());
  alert.mockRestore();
}

beforeEach(() => __resetDraftChatStore());

test('deleting the chat on screen opens a new chat', async () => {
  await openChat('/chat/s-open');
  await deleteChat('Open chat');
  expect(pathname()).toBe('/chat/new');
});

test('deleting a started new chat that is on screen opens a fresh one', async () => {
  await openChat('/chat/new');
  await act(async () => sendFirstMessage('s-open'));
  const before = mounts;
  await deleteChat('Open chat');
  expect(pathname()).toBe('/chat/new');
  expect(mounts).toBe(before + 1);
});

test('deleting another chat stays on the current one', async () => {
  await openChat('/chat/s-open');
  await deleteChat('Other chat');
  expect(pathname()).toBe('/chat/s-open');
});
