import { approvalChoices, approvalView } from '../src/lib/approval';

describe('approvalView', () => {
  it('reads the prompt payload', () => {
    expect(approvalView({ session_id: 's', request_id: 'r', command: 'rm -rf x', description: 'delete', tool_name: 'terminal', choices: ['once', 'deny'] }))
      .toEqual({ command: 'rm -rf x', description: 'delete', patternKey: '', toolName: 'terminal' });
  });
  it('takes the first of pattern_keys', () => {
    expect(approvalView({ command: 'rm -rf x', description: 'd', pattern_keys: ['recursive delete'] }))
      .toEqual({ command: 'rm -rf x', description: 'd', patternKey: 'recursive delete', toolName: '' });
  });
  // Sim S1 §2 V8 / S2 §3: 0.21.5 sends description === pattern_key ("delete in root path"), which the
  // card then showed twice (header key + description line).
  it('drops a description that only repeats the pattern key', () => {
    expect(approvalView({ command: 'rm -rf /', description: 'delete in root path', pattern_key: 'delete in root path' }))
      .toEqual({ command: 'rm -rf /', description: '', patternKey: 'delete in root path', toolName: '' });
    expect(approvalView({ command: 'rm -rf /', description: 'Delete in root path ', pattern_keys: ['delete in root path'] }).description).toBe('');
  });
  it('tolerates garbage', () => {
    expect(approvalView(null)).toEqual({ command: '', description: '', patternKey: '', toolName: '' });
  });
});

describe('approvalChoices', () => {
  test.each([
    [{ choices: ['once', 'session', 'always', 'deny'] }, { session: true, always: true }],
    [{ choices: ['once', 'session', 'deny'] }, { session: true, always: false }],
    [{ choices: ['once', 'deny'] }, { session: false, always: false }],
    [{ choices: ['once', 'deny'], allow_session: true, allow_permanent: true }, { session: false, always: false }], // choices win
    [{ choices: ['once', 'bogus', 7, 'always', 'deny'] }, { session: false, always: true }],
    [{}, { session: false, always: false }], // v1.0.0 always sends choices: none sent, none offered
    [null, { session: false, always: false }],
  ])('%j → %j', (params, expected) => {
    expect(approvalChoices(params)).toEqual(expected);
  });
});
