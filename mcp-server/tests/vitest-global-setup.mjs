import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const worktreeRootEnv = 'AGENT_TEAM_WORKTREE_ROOT';
const prefix = 'agent-team-vitest-wt-';

export default function setup() {
  const previous = Object.keys(process.env)
    .filter((key) => process.platform === 'win32' ? /^agent_team_worktree_root$/i.test(key) : key === worktreeRootEnv)
    .map((key) => [key, process.env[key]]);
  if (previous.some(([, value]) => value?.trim())) return;

  const baseTemp = realpathSync.native(tmpdir());
  const dir = realpathSync.native(mkdtempSync(join(baseTemp, prefix)));
  // Clear blank aliases so Windows workers inherit only the canonical key.
  for (const [key] of previous) delete process.env[key];
  process.env[worktreeRootEnv] = dir;

  return () => {
    try {
      if (dirname(dir) !== baseTemp || !basename(dir).startsWith(prefix)) {
        throw new Error('Refusing to remove an unexpected Vitest worktree root');
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } finally {
      delete process.env[worktreeRootEnv];
      for (const [key, value] of previous) {
        if (value !== undefined) process.env[key] = value;
      }
    }
  };
}
