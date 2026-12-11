import {
  composerMode,
  initialTurnModel,
  type TurnModel,
} from '../turn-controller';

const at = (turn: TurnModel['turn']): TurnModel => ({ ...initialTurnModel(), turn });

describe('composerMode', () => {
  it('idle: send, enabled by text or by a staged photo alone (review m9)', () => {
    expect(composerMode(at('idle'), false, false)).toEqual({ kind: 'send', enabled: false });
    expect(composerMode(at('idle'), true, false)).toEqual({ kind: 'send', enabled: true });
    expect(composerMode(at('idle'), false, true)).toEqual({ kind: 'send', enabled: true });
  });
  it('waiting/streaming: Stop always; steer only with text (images are not steerable)', () => {
    for (const t of ['waiting', 'streaming'] as const) {
      expect(composerMode(at(t), false, false)).toEqual({ kind: 'stop+steer', stopEnabled: true, steerEnabled: false });
      expect(composerMode(at(t), true, true)).toEqual({ kind: 'stop+steer', stopEnabled: true, steerEnabled: true });
      expect(composerMode(at(t), false, true)).toEqual({ kind: 'stop+steer', stopEnabled: true, steerEnabled: false });
    }
  });
  it('stopping: Stop and steer disabled', () => {
    expect(composerMode(at('stopping'), true, false)).toEqual({ kind: 'stop+steer', stopEnabled: false, steerEnabled: false });
  });
});

// Request re-delivery/resolution (D1/D2: re-arm as pending, keep receivedAt/anchorKey, clear
// cancelReason/resolution, merge params.answers, skipped) is pinned by Plan A's own suite —
// see src/lib/__tests__/turn-controller.test.ts:94-134. Not duplicated here (Preflight F5).
