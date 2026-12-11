// Drift guard: the vendored files are byte-for-byte what scripts/sync-gateway-contract.sh wrote.
// Any hand edit fails here — re-vendor with the script instead.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

const dir = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(dir, 'VENDORED.json'), 'utf8')) as {
  tag: string;
  commit: string;
  files: Record<string, { upstream_sha256: string; vendored_sha256: string }>;
};
const sha = (name: string) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');

describe('vendored hermes-gateway drift guard', () => {
  it('pins v1.0.0', () => {
    expect(manifest.tag).toBe('v1.0.0');
    expect(manifest.commit).toBe('2e0157dd930767521e3f9ed1a7f61a7b59a0576d');
  });

  it('covers exactly the seven sources plus LICENSE', () => {
    expect(Object.keys(manifest.files).sort()).toEqual([
      'LICENSE',
      'gateway-contract.generated.ts',
      'gateway-events.ts',
      'gateway-liveness-policy.ts',
      'json-rpc-channel.ts',
      'json-rpc-gateway.ts',
      'user-device.ts',
      'websocket-url.ts',
    ]);
  });

  it.each(Object.keys(manifest.files))('%s matches its recorded vendored_sha256', (name) => {
    expect(sha(name)).toBe(manifest.files[name].vendored_sha256);
  });

  it('no relative import keeps its .js suffix (the one mechanical edit)', () => {
    for (const name of Object.keys(manifest.files).filter((n) => n.endsWith('.ts'))) {
      expect(readFileSync(join(dir, name), 'utf8')).not.toMatch(/from '\.\/[^']+\.js'/);
    }
  });
});
