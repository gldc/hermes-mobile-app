// The add flow: the custom server form. The REST layer, Face ID
// and the sign-in hook are mocked; the screens, the secret form and the stores are real.
import { Stack, router } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';
import { McpPreflightError, type McpServer } from '../src/api/mcp';
import { AuthError, HttpError } from '../src/api/restClient';
import ConnectorsScreen from '../src/app/connectors';
import CustomConnectorScreen from '../src/app/connectors/custom';
import ConnectorDetailScreen from '../src/app/connectors/server/[name]';
import { __resetSessionMcpStore, getMcpChangePending } from '../src/session-mcp-store';

jest.mock('../src/components/icon', () => ({ Icon: () => null }));

let mockBaseUrl = 'https://hermes.example.ts.net';
jest.mock('../src/connection', () => ({
  withAuthRetry: (fn: (r: unknown) => Promise<unknown>) => fn({}),
  getRest: () => ({ baseUrl: mockBaseUrl }),
}));

const mockList = jest.fn();
const mockAdd = jest.fn();
jest.mock('../src/api/mcp', () => ({
  ...jest.requireActual('../src/api/mcp'),
  listMcpServers: (...a: unknown[]) => mockList(...a),
  addMcpServer: (...a: unknown[]) => mockAdd(...a),
  setMcpServerEnabled: jest.fn(),
  removeMcpServer: jest.fn(),
}));

const mockAuthenticate = jest.fn();
jest.mock('../src/lib/biometric', () => ({
  confirmWithBiometrics: (...a: unknown[]) => mockAuthenticate(...a),
}));

const mockRequestSignIn = jest.fn();
jest.mock('../src/components/connector-sign-in', () => ({
  ...jest.requireActual('../src/components/connector-sign-in'),
  useConnectorSignIn: () => ({ phase: null, cancelling: false, signIn: jest.fn(), cancel: jest.fn() }),
  consumeSignInRequest: () => false,
  dropSignInRequest: () => {},
  requestSignInOnOpen: (name: string) => mockRequestSignIn(name),
}));

function server(over: Partial<McpServer> = {}): McpServer {
  return {
    name: 'linear',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    command: null,
    args: [],
    env: {},
    auth: 'oauth',
    enabled: true,
    tools: null,
    source: 'config',
    plugin: null,
    ...over,
  };
}

const SECRET = 'cs-7f31-very-secret';

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

let pathname: () => string;
/** The path with its query: what a route param would show up in. */
let fullPath: () => string;

async function open(...urls: string[]) {
  const rendered = renderRouter(
    {
      _layout: () => <Stack />,
      index: () => <Text>sign in</Text>,
      connectors: ConnectorsScreen,
      'connectors/custom': CustomConnectorScreen,
      'connectors/server/[name]': ConnectorDetailScreen,
      'chat/[id]': () => <Text>a chat</Text>,
    },
    { initialUrl: '/' },
  );
  pathname = () => rendered.getPathname();
  fullPath = () => rendered.getPathnameWithParams();
  await rendered;
  for (const url of urls) {
    await act(async () => router.push(url as never));
    await flush();
  }
}

const pressAdd = () =>
  act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Add connector' }));
  });

beforeEach(() => {
  __resetSessionMcpStore();
  mockBaseUrl = 'https://hermes.example.ts.net';
  for (const m of [mockList, mockAdd, mockAuthenticate, mockRequestSignIn]) m.mockReset();
  mockList.mockResolvedValue([]);
  mockAuthenticate.mockResolvedValue({ ok: true });
});

describe('Custom server', () => {
  const url = () => screen.getByLabelText('Server URL');
  const name = () => screen.getByLabelText('Name');
  const choose = (label: string) =>
    act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: label }));
    });

  it('suggests a name from the URL until he edits the name', async () => {
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://mcp.linear.app/mcp');
    expect(name().props.value).toBe('linear');
    await fireEvent.changeText(name(), 'mine');
    await fireEvent.changeText(url(), 'https://gws.mcp.gldc.io/');
    expect(name().props.value).toBe('mine');
  });

  it('checks the name and URL before sending anything', async () => {
    await open('/connectors', '/connectors/custom');
    await pressAdd();
    expect(screen.getByText('Enter the server URL.')).toBeTruthy();
    expect(screen.getByText('Enter a name.')).toBeTruthy();
    await fireEvent.changeText(url(), 'ftp://x.example');
    expect(screen.getByText('Enter a URL that starts with https://')).toBeTruthy();
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('cautions on http as soon as it is typed', async () => {
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'http://10.0.0.5:8000/mcp');
    expect(screen.getByText('Traffic between your gateway and this server will not be encrypted.')).toBeTruthy();
  });

  it('no auth: adds without Face ID and lands on the detail', async () => {
    mockAdd.mockResolvedValue(server({ name: 'mine', auth: null, url: 'https://x.example/mcp' }));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await fireEvent.changeText(name(), 'mine');
    mockList.mockResolvedValue([server({ name: 'mine', auth: null, url: 'https://x.example/mcp' })]);
    await pressAdd();
    await flush(20);
    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(mockAdd).toHaveBeenCalledWith({}, { name: 'mine', url: 'https://x.example/mcp', auth: 'none' }, null);
    expect(pathname()).toBe('/connectors/server/mine');
    expect(mockRequestSignIn).not.toHaveBeenCalled();
    expect(getMcpChangePending()).toBe(true);
    await act(async () => router.back());
    await flush();
    expect(pathname()).toBe('/connectors');
  });

  it('bearer token: Face ID first; the token goes only into the add call, never into the route', async () => {
    mockAdd.mockResolvedValue(server({ name: 'mine', auth: 'header', url: 'https://x.example/mcp' }));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await choose('Bearer token');
    await fireEvent.changeText(screen.getByLabelText('Token'), SECRET);
    mockList.mockResolvedValue([server({ name: 'x', auth: 'header', url: 'https://x.example/mcp' })]);
    const order: string[] = [];
    mockAuthenticate.mockImplementation(async () => {
      order.push('face-id');
      return { ok: true };
    });
    mockAdd.mockImplementation(async () => {
      order.push('add');
      return server({ name: 'x', auth: 'header', url: 'https://x.example/mcp' });
    });
    await pressAdd();
    await flush(20);
    expect(order).toEqual(['face-id', 'add']);
    expect(mockAdd).toHaveBeenCalledWith({}, { name: 'x', url: 'https://x.example/mcp', auth: 'header', bearer_token: SECRET }, null);
    expect(pathname()).toBe('/connectors/server/x');
    expect(fullPath()).not.toContain(SECRET);
    expect(screen.queryByDisplayValue(SECRET)).toBeNull();
    expect(screen.queryByText(new RegExp(SECRET))).toBeNull();
  });

  it('bearer token without a token stops before Face ID', async () => {
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await choose('Bearer token');
    await pressAdd();
    expect(screen.getByText('Token is required.')).toBeTruthy();
    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('switching the authentication away from Bearer token drops what was typed', async () => {
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await choose('Bearer token');
    await fireEvent.changeText(screen.getByLabelText('Token'), SECRET);
    await choose('None');
    expect(screen.queryByLabelText('Token')).toBeNull();
    await choose('Bearer token');
    expect(screen.getByLabelText('Token').props.value).toBe('');
  });

  it('OAuth: adds, then asks the detail to start the sign-in', async () => {
    mockAdd.mockResolvedValue(server({ name: 'x', auth: 'oauth', url: 'https://x.example/mcp' }));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await choose('OAuth');
    mockList.mockResolvedValue([server({ name: 'x', url: 'https://x.example/mcp' })]);
    await pressAdd();
    await flush(20);
    expect(mockAdd).toHaveBeenCalledWith({}, { name: 'x', url: 'https://x.example/mcp', auth: 'oauth' }, null);
    expect(mockRequestSignIn).toHaveBeenCalledWith('x');
    expect(pathname()).toBe('/connectors/server/x');
  });

  it('OAuth is refused, with the reason, when the gateway is not on https', async () => {
    mockBaseUrl = 'http://100.89.28.11:9119';
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await choose('OAuth');
    expect(screen.getByText('OAuth sign-in needs the gateway on an https:// address.')).toBeTruthy();
    await pressAdd();
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('a name that exists shows the gateway’s reason and stays on the form', async () => {
    mockAdd.mockRejectedValue(new HttpError(409, "Server 'x' already exists"));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await pressAdd();
    await flush(20);
    expect(screen.getByText("Server 'x' already exists")).toBeTruthy();
    expect(pathname()).toBe('/connectors/custom');
    expect(getMcpChangePending()).toBe(false);
  });

  it('an answer that never arrived: goes to the connector only if the gateway now has THIS server', async () => {
    mockAdd.mockImplementation(async () => {
      mockList.mockResolvedValue([server({ name: 'x', auth: null, url: 'https://x.example/mcp' })]);
      throw new HttpError(0, 'request timed out after 20s');
    });
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await pressAdd();
    await flush(30);
    expect(pathname()).toBe('/connectors/server/x');
  });

  it('an answer that never arrived, and a different server already has that name: stays and says so', async () => {
    mockAdd.mockImplementation(async () => {
      mockList.mockResolvedValue([server({ name: 'x', url: 'https://someone-else.example/mcp' })]);
      throw new HttpError(0, 'request timed out after 20s');
    });
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await pressAdd();
    await flush(30);
    expect(pathname()).toBe('/connectors/custom');
    expect(screen.getByText('The gateway did not answer in time. Check the list before trying again.')).toBeTruthy();
    expect(mockRequestSignIn).not.toHaveBeenCalled();
  });

  it('the fields are locked while the request is out', async () => {
    let finish!: (v: McpServer) => void;
    mockAdd.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await act(async () => {
      void fireEvent.press(screen.getByRole('button', { name: 'Add connector' }));
    });
    await flush();
    expect(url().props.editable).toBe(false);
    expect(name().props.editable).toBe(false);
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeDisabled();
    await act(async () => finish(server({ name: 'x', auth: null, url: 'https://x.example/mcp' })));
    await flush(20);
  });

  it('a dead session goes to sign-in', async () => {
    mockAdd.mockRejectedValue(new AuthError('session expired'));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(url(), 'https://x.example/mcp');
    await pressAdd();
    await flush(20);
    expect(pathname()).toBe('/');
  });
});

describe('Connectors list — entry points', () => {
  it('the empty state offers to add a connector', async () => {
    await open('/connectors');
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Add a connector' }));
    });
    await flush();
    expect(pathname()).toBe('/connectors/custom');
  });

  it('no add entry point on a gateway that does not support connectors', async () => {
    mockList.mockRejectedValue(new HttpError(404, 'Not Found'));
    await open('/connectors');
    expect(screen.queryByRole('button', { name: 'Add a connector' })).toBeNull();
  });
});

// --- branch review: a late answer must not pull him away from where he went -----------------

describe('A request that answers after he went elsewhere', () => {
  it('custom add: a chat opened on top stays; the form says it was added', async () => {
    let finish!: (v: McpServer) => void;
    mockAdd.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(screen.getByLabelText('Server URL'), 'https://x.example/mcp');
    await act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: 'OAuth' }));
    });
    await act(async () => {
      void fireEvent.press(screen.getByRole('button', { name: 'Add connector' }));
    });
    await flush();
    await act(async () => router.navigate('/chat/abc' as never));
    await flush();
    await act(async () => finish(server({ name: 'x', url: 'https://x.example/mcp' })));
    await flush(20);
    expect(pathname()).toBe('/chat/abc');
    expect(mockRequestSignIn).not.toHaveBeenCalled();
    expect(getMcpChangePending()).toBe(true);
    await act(async () => router.back());
    await flush();
    expect(screen.getByText('Added. Open it from the Connectors list.')).toBeTruthy();
  });

  it('custom add: leaving the form altogether — its late success does not navigate', async () => {
    let finish!: (v: McpServer) => void;
    mockAdd.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(screen.getByLabelText('Server URL'), 'https://x.example/mcp');
    await act(async () => {
      void fireEvent.press(screen.getByRole('button', { name: 'Add connector' }));
    });
    await flush();
    await act(async () => router.dismissTo('/' as never));
    await flush();
    await act(async () => finish(server({ name: 'x', auth: null, url: 'https://x.example/mcp' })));
    await flush(20);
    expect(pathname()).toBe('/');
    expect(getMcpChangePending()).toBe(true);
  });
});

describe('Branch review: smaller cases', () => {
  it('after a failed add the token is on screen exactly once: in its own field', async () => {
    mockAdd.mockRejectedValue(new HttpError(409, "Server 'x' already exists"));
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(screen.getByLabelText('Server URL'), 'https://x.example/mcp');
    await act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: 'Bearer token' }));
    });
    await fireEvent.changeText(screen.getByLabelText('Token'), SECRET);
    await pressAdd();
    await flush(20);
    expect(screen.getByText("Server 'x' already exists")).toBeTruthy();
    expect(screen.getAllByDisplayValue(SECRET)).toHaveLength(1);
    expect(screen.queryAllByText(new RegExp(SECRET))).toHaveLength(0);
    expect(fullPath()).not.toContain(SECRET);
  });

  it('the authentication choices are radios that report which one is checked', async () => {
    await open('/connectors', '/connectors/custom');
    expect(screen.getByRole('radio', { name: 'None' }).props.accessibilityState.checked).toBe(true);
    await act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: 'OAuth' }));
    });
    expect(screen.getByRole('radio', { name: 'OAuth' }).props.accessibilityState.checked).toBe(true);
    expect(screen.getByRole('radio', { name: 'None' }).props.accessibilityState.checked).toBe(false);
  });

  it('a URL that carries a key or credentials gets a caution', async () => {
    await open('/connectors', '/connectors/custom');
    await fireEvent.changeText(screen.getByLabelText('Server URL'), 'https://x.example/mcp?api_key=abc');
    expect(screen.getByText(/This URL carries a key or credentials/)).toBeTruthy();
  });
});
