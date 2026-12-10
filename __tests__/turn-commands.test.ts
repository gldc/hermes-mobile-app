import { RpcError } from '../src/api/gatewayClient';
import {
  completionEffects,
  createTurnCommands,
  restoreSteerText,
  STOP_FALLBACK_MS,
  type TurnCommandDeps,
} from '../src/lib/turn-commands';
import type { TurnAction, TurnState } from '../src/lib/turn-controller';
import { createSubmitter } from '../src/lib/submit';

const unsubscribed = () => new RpcError('permission_denied', 4001, { reason: 'permission_denied', field: 'subscription' });
/** What every submit carries at v1.0.0. */
const submitted = (session_id: string, text: string) => ({
  session_id, text, queued: true, clarify_batch: true, submission_id: expect.stringMatching(/^[0-9a-f]{32}$/),
});
const stale = () => new RpcError('stale_generation', 4001, { reason: 'stale_generation' });
const gone = () => new RpcError('not_found', 4001, { reason: 'not_found' });

function harness() {
  const calls: Array<{ method: string; params: unknown }> = [];
  const actions: TurnAction[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const replies: Record<string, unknown[]> = {};
  let state: TurnState = 'streaming';
  let live = 'live-1';
  const onCall: Array<(method: string) => void> = [];
  const deps: TurnCommandDeps = {
    submitter: {
      send: (...a) => submitter.send(...a),
      queuedAdmission: () => submitter.queuedAdmission(),
    },
    call: (async (method: string, params: unknown) => {
      calls.push({ method, params });
      onCall.forEach((f) => f(method));
      const next = replies[method]?.shift();
      if (next instanceof Error) throw next;
      return next ?? {};
    }) as unknown as TurnCommandDeps['call'],
    dispatch: (a) => {
      actions.push(a);
      if (a.type === 'stop.sent') state = 'stopping';
      if (a.type === 'stop.failed') state = 'streaming';
      if (a.type === 'submit.sent' && state === 'idle') state = 'waiting';
    },
    liveSessionId: () => live,
    // The session record: each live id has its own current generation.
    generation: (sid) => (sid === 'live-1' ? 7 : 9),
    turnState: () => state,
    resumeStored: jest.fn(async () => {
      live = 'live-2';
      return live; // A's ChatTransport.resumeStored() resolves the fresh live id
    }),
    reconnect: jest.fn(async () => {}),
    reloadHistory: jest.fn(async () => {}),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
  };
  const submitter = createSubmitter(deps);
  const reply = (method: string, ...values: unknown[]) => {
    replies[method] = values;
  };
  return { deps, submitter, calls, actions, timers, reply, onCall, setState: (s: TurnState) => (state = s) };
}

describe('one submitter for the composer and the steer fallback', () => {
  it('a Send after a steer fallback timed out repeats its id, so the message cannot run twice', async () => {
    const h = harness();
    h.reply('session.steer', { status: 'rejected' });
    h.reply('prompt.submit', new RpcError('request timed out', -1));
    expect(await createTurnCommands(h.deps).steer('go on')).toMatchObject({ kind: 'error' });
    await h.submitter.send('live-1', 'go on'); // the composer's Send
    const ids = h.calls.filter((c) => c.method === 'prompt.submit').map((c) => (c.params as { submission_id: string }).submission_id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });
});

describe('stop on a message that has not started', () => {
  it('cancels that admission instead of interrupting', async () => {
    const h = harness();
    h.reply('prompt.submit', { status: 'queued', admission_id: 'adm-1' });
    h.reply('prompt.cancel', { status: 'terminal', outcome: 'cancelled', admission_id: 'adm-1' });
    await h.submitter.send('live-1', 'hi');
    h.setState('waiting');
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: true });
    expect(h.calls.slice(1)).toEqual([{ method: 'prompt.cancel', params: { session_id: 'live-1', admission_id: 'adm-1' } }]);
    expect(h.actions).toEqual([{ type: 'stop.sent' }]);
  });
  it('a failed cancel is reported', async () => {
    const h = harness();
    h.reply('prompt.submit', { status: 'queued', admission_id: 'adm-1' });
    h.reply('prompt.cancel', new RpcError('boom', -1));
    await h.submitter.send('live-1', 'hi');
    h.setState('waiting');
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: false, message: 'boom' });
    expect(h.actions.at(-1)).toEqual({ type: 'stop.failed' });
  });
  it('a streaming turn is still interrupted', async () => {
    const h = harness();
    h.reply('prompt.submit', { status: 'queued', admission_id: 'adm-1' });
    await h.submitter.send('live-1', 'hi');
    await createTurnCommands(h.deps).stop();
    expect(h.calls.at(-1)?.method).toBe('session.interrupt');
  });
});

describe('stop', () => {
  it('goes to stopping, interrupts the live session, ignores the result, arms the 15 s fallback', async () => {
    const h = harness();
    h.reply('session.interrupt', { status: 'not_interrupted' });
    const out = await createTurnCommands(h.deps).stop();
    expect(out).toEqual({ ok: true });
    expect(h.actions).toEqual([{ type: 'stop.sent' }]);
    expect(h.calls).toEqual([{ method: 'session.interrupt', params: { session_id: 'live-1', execution_generation: 7 } }]);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(STOP_FALLBACK_MS);
  });
  it('not subscribed → resumes the stored id and retries once on the new live id', async () => {
    const h = harness();
    h.reply('session.interrupt', unsubscribed(), { status: 'interrupted' });
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: true });
    expect(h.deps.resumeStored).toHaveBeenCalledTimes(1);
    expect(h.calls.map((c) => c.params)).toEqual([
      { session_id: 'live-1', execution_generation: 7 },
      { session_id: 'live-2', execution_generation: 9 },
    ]);
  });
  it('stale generation, turn still running after the resume → retries with the fresh generation', async () => {
    const h = harness();
    h.reply('session.interrupt', stale(), {});
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: true });
    expect(h.deps.resumeStored).toHaveBeenCalledTimes(1);
    expect(h.calls[1].params).toEqual({ session_id: 'live-2', execution_generation: 9 });
    expect(h.timers).toHaveLength(1);
  });
  it('stale generation and nothing running after the resume → already stopped, no retry, no error', async () => {
    const h = harness();
    h.reply('session.interrupt', stale());
    (h.deps.resumeStored as jest.Mock).mockImplementationOnce(async () => {
      h.setState('idle'); // the resume seeded running:false
      return 'live-2';
    });
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: true });
    expect(h.calls).toHaveLength(1);
    expect(h.actions).toEqual([{ type: 'stop.sent' }]);
    expect(h.timers).toHaveLength(0);
  });
  it('refused twice → stop.failed and an inline error', async () => {
    const h = harness();
    h.reply('session.interrupt', gone(), new RpcError('gone again', 4001, { reason: 'not_found' }));
    const out = await createTurnCommands(h.deps).stop();
    expect(out).toEqual({ ok: false, message: 'gone again' });
    expect(h.actions).toEqual([{ type: 'stop.sent' }, { type: 'stop.failed' }]);
    expect(h.timers).toHaveLength(0);
  });
  it('any other error → stop.failed, Stop re-enabled, no resume', async () => {
    const h = harness();
    h.reply('session.interrupt', new RpcError('boom', 5000));
    expect(await createTurnCommands(h.deps).stop()).toEqual({ ok: false, message: 'boom' });
    expect(h.deps.resumeStored).not.toHaveBeenCalled();
    expect(h.actions.at(-1)).toEqual({ type: 'stop.failed' });
  });
  it('a second tap while stopping sends nothing', async () => {
    const h = harness();
    h.setState('stopping');
    await createTurnCommands(h.deps).stop();
    expect(h.calls).toHaveLength(0);
  });
  it('no live session id → "Not connected." before dispatching stop.sent (F8)', async () => {
    const h = harness();
    h.deps.liveSessionId = () => null;
    const out = await createTurnCommands(h.deps).stop();
    expect(out).toEqual({ ok: false, message: 'Not connected.' });
    expect(h.actions).toEqual([]); // never entered 'stopping'
    expect(h.calls).toHaveLength(0);
    expect(h.timers).toHaveLength(0);
  });
  it('fallback fires a stop-timeout reconnect only if still stopping', async () => {
    const h = harness();
    const cmds = createTurnCommands(h.deps);
    await cmds.stop();
    h.timers[0].fn();
    expect(h.deps.reconnect).toHaveBeenCalledWith('stop-timeout');
    const h2 = harness();
    await createTurnCommands(h2.deps).stop();
    h2.setState('idle'); // message.complete{interrupted} arrived
    h2.timers[0].fn();
    expect(h2.deps.reconnect).not.toHaveBeenCalled();
  });
  it('after the stop-timeout reconnect, a turn still "stopping" re-enables Stop (never stuck on Stopping…)', async () => {
    // A keeps `stopping` on resume.seeded{running:true} (A deviation 6), so if the interrupt never
    // landed the composer would otherwise stay disabled forever.
    const h = harness();
    await createTurnCommands(h.deps).stop();
    h.timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.actions.at(-1)).toEqual({ type: 'stop.failed' });
    const h2 = harness();
    await createTurnCommands(h2.deps).stop();
    (h2.deps.reconnect as jest.Mock).mockImplementationOnce(async () => h2.setState('idle')); // resume: not running
    h2.timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(h2.actions).toEqual([{ type: 'stop.sent' }]);
  });
  it('a rejecting stop-timeout reconnect leaves no unhandled rejection, and stop.failed still dispatches (F7)', async () => {
    const h = harness();
    const onUnhandled = jest.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      (h.deps.reconnect as jest.Mock).mockImplementationOnce(async () => {
        throw new Error('offline');
      });
      await createTurnCommands(h.deps).stop();
      h.timers[0].fn();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(h.actions.at(-1)).toEqual({ type: 'stop.failed' });
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
  it('a new stop cancels the previous timer; dispose cancels the current one', async () => {
    const h = harness();
    const cmds = createTurnCommands(h.deps);
    await cmds.stop();
    h.setState('streaming');
    await cmds.stop();
    expect(h.timers[0].cancelled).toBe(true);
    cmds.dispose();
    expect(h.timers[1].cancelled).toBe(true);
  });
});

describe('steer', () => {
  it('queued → steered, exactly one session.steer, no submit', async () => {
    const h = harness();
    h.reply('session.steer', { status: 'queued', text: 'use tabs' });
    expect(await createTurnCommands(h.deps).steer('use tabs')).toEqual({ kind: 'steered' });
    expect(h.calls).toEqual([{ method: 'session.steer', params: { session_id: 'live-1', execution_generation: 7, text: 'use tabs' } }]);
  });
  it('rejected → prompt.submit with queued:true and submit.sent', async () => {
    const h = harness();
    h.reply('session.steer', { status: 'rejected', text: 'x' });
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'submitted' });
    expect(h.calls[1]).toEqual({ method: 'prompt.submit', params: submitted('live-1', 'x') });
    expect(h.actions).toEqual([{ type: 'submit.sent' }]);
  });
  it('stale generation, turn still running → retries the steer with the fresh generation', async () => {
    const h = harness();
    h.reply('session.steer', stale(), { status: 'queued', text: 'x' });
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'steered' });
    expect(h.calls[1].params).toEqual({ session_id: 'live-2', execution_generation: 9, text: 'x' });
  });
  it('stale generation and the turn is over → the text is queued as a new message', async () => {
    const h = harness();
    h.reply('session.steer', stale());
    (h.deps.resumeStored as jest.Mock).mockImplementationOnce(async () => {
      h.setState('idle');
      return 'live-1';
    });
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'submitted' });
    expect(h.calls.map((c) => c.method)).toEqual(['session.steer', 'prompt.submit']);
  });
  it('not subscribed → resume and retry the steer once', async () => {
    const h = harness();
    h.reply('session.steer', unsubscribed(), { status: 'queued', text: 'x' });
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'steered' });
    expect(h.calls.map((c) => c.params)).toEqual([
      { session_id: 'live-1', execution_generation: 7, text: 'x' },
      { session_id: 'live-2', execution_generation: 9, text: 'x' },
    ]);
  });
  it('other errors → error outcome, no submit', async () => {
    const h = harness();
    h.reply('session.steer', new RpcError('failed', 5000));
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'error', message: 'failed' });
    expect(h.calls).toHaveLength(1);
  });
  it('a fallback submit the gateway had already finished reloads history instead of waiting', async () => {
    const h = harness();
    h.reply('session.steer', { status: 'rejected', text: 'x' });
    h.reply('prompt.submit', { status: 'terminal', outcome: 'completed' });
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'submitted' });
    expect(h.deps.reloadHistory).toHaveBeenCalledTimes(1);
    expect(h.actions).toEqual([]);
  });
  it('a failing fallback submit is an error outcome', async () => {
    const h = harness();
    h.reply('session.steer', { status: 'rejected', text: 'x' });
    h.reply('prompt.submit', new RpcError('slot limit', 4090));
    expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'error', message: 'slot limit' });
  });
  describe('steer racing turn end (Review Focus 3)', () => {
    it('turn ends locally while the steer is in flight, server still queued it → steered, no submit', async () => {
      const h = harness();
      h.onCall.push((m) => m === 'session.steer' && h.setState('idle'));
      h.reply('session.steer', { status: 'queued', text: 'x' });
      expect(await createTurnCommands(h.deps).steer('x')).toEqual({ kind: 'steered' });
      expect(h.calls.map((c) => c.method)).toEqual(['session.steer']);
    });
    it('turn ended server-side → rejected → one queued submit that moves idle to waiting', async () => {
      const h = harness();
      h.onCall.push((m) => m === 'session.steer' && h.setState('idle'));
      h.reply('session.steer', { status: 'rejected', text: 'x' });
      await createTurnCommands(h.deps).steer('x');
      expect(h.calls.filter((c) => c.method === 'prompt.submit')).toHaveLength(1);
      expect(h.deps.turnState()).toBe('waiting');
    });
  });
});

describe('helpers', () => {
  it('restoreSteerText puts the failed text back without clobbering new typing', () => {
    expect(restoreSteerText('', 'use tabs')).toBe('use tabs');
    expect(restoreSteerText('  ', 'use tabs')).toBe('use tabs');
    expect(restoreSteerText('and spaces', 'use tabs')).toBe('use tabs\nand spaces');
  });
  it('completionEffects: Stopped marker on interrupted, success haptic only for live complete', () => {
    expect(completionEffects('interrupted', false)).toEqual({ stoppedMarker: true, successHaptic: false });
    expect(completionEffects('complete', false)).toEqual({ stoppedMarker: false, successHaptic: true });
    expect(completionEffects('complete', true)).toEqual({ stoppedMarker: false, successHaptic: false });
    expect(completionEffects('error', false)).toEqual({ stoppedMarker: false, successHaptic: false });
  });
});
