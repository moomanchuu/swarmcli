import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installIntegration } from '../src/integrations/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('installIntegration', () => {
  it('merges .mcp.json cleanly and writes Claude slash commands in project scope', () => {
    const repoRoot = createTempDir('swarm-int-claude-');
    writeFileSync(
      join(repoRoot, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            existingTool: { command: 'existing-bin', args: ['--flag'] },
          },
          customKey: 42,
        },
        null,
        2,
      ),
      'utf8',
    );

    const res = installIntegration({
      target: 'claude',
      repoRoot,
      scope: 'project',
    });

    expect(res.files[0]).toMatchObject({
      target: 'claude',
      action: 'merged',
      path: join(repoRoot, '.mcp.json'),
    });

    const mcpJson = JSON.parse(readFileSync(join(repoRoot, '.mcp.json'), 'utf8'));
    expect(mcpJson.customKey).toBe(42);
    expect(mcpJson.mcpServers.existingTool).toEqual({ command: 'existing-bin', args: ['--flag'] });
    expect(mcpJson.mcpServers['swarm-orchestrator']).toMatchObject({
      command: process.execPath,
      args: [expect.stringMatching(/host-bin\.js$/), '--repo', resolve(repoRoot)],
    });

    for (const cmd of ['swarm.md', 'swarm-diff.md', 'swarm-merge.md', 'swarm-doctor.md']) {
      expect(existsSync(join(repoRoot, '.claude', 'commands', cmd))).toBe(true);
    }
    expect(existsSync(join(repoRoot, '.claude', 'commands', 'swarm-model.md'))).toBe(false);

    const swarmCmd = readFileSync(join(repoRoot, '.claude', 'commands', 'swarm.md'), 'utf8');
    expect(swarmCmd).toContain('swarm_roster_options');
    expect(swarmCmd).toContain('AskUserQuestion');
    expect(swarmCmd).toContain('--last');
    expect(swarmCmd).toContain('handoffSummary');
    expect(swarmCmd).toContain('learnings');

    // Re-running without --force skips existing artifacts rather than overwriting
    const rerun = installIntegration({ target: 'claude', repoRoot, scope: 'project' });
    expect(rerun.files.every((f) => f.action === 'skipped')).toBe(true);
  });

  it('rejects corrupt .mcp.json before touching any files', () => {
    const repoRoot = createTempDir('swarm-int-corrupt-');
    writeFileSync(join(repoRoot, '.mcp.json'), '{not-valid-json', 'utf8');

    expect(() =>
      installIntegration({ target: 'claude', repoRoot, scope: 'project' }),
    ).toThrow(/invalid JSON/i);
  });

  it('writes Antigravity plugin bundle in project and global scopes and supports Claude global', () => {
    const repoRoot = createTempDir('swarm-int-agy-');
    const globalDir = createTempDir('swarm-int-global-');

    const dry = installIntegration({ target: 'all', repoRoot, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.files.every((f) => f.action === 'planned')).toBe(true);
    expect(existsSync(join(repoRoot, '.agents'))).toBe(false);

    const agyRes = installIntegration({ target: 'agy', repoRoot, scope: 'project' });
    expect(agyRes.files).toHaveLength(3);
    const pluginDir = join(repoRoot, '.agents', 'plugins', 'swarmcli');
    expect(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'))).toEqual({
      name: 'swarmcli',
    });
    const agyMcp = JSON.parse(readFileSync(join(pluginDir, 'mcp_config.json'), 'utf8'));
    expect(agyMcp.mcpServers['swarm-orchestrator'].args).toEqual([
      expect.stringMatching(/host-bin\.js$/),
      '--repo',
      resolve(repoRoot),
    ]);
    const skillContent = readFileSync(join(pluginDir, 'skills', 'swarmcli', 'SKILL.md'), 'utf8');
    expect(skillContent).toContain('name: swarmcli');
    expect(skillContent).toContain('swarm_roster_options');
    expect(skillContent).toContain('ask_question');
    expect(skillContent).toContain('lastUsed');
    expect(skillContent).toContain('handoffSummary');
    expect(skillContent).not.toContain('swarm_set_model');

    const globalClaude = installIntegration({
      target: 'claude',
      repoRoot,
      scope: 'global',
      globalConfigDir: join(globalDir, 'claude'),
    });
    expect(existsSync(join(globalDir, 'claude', 'commands', 'swarm.md'))).toBe(true);
    expect(globalClaude.notes[0]).toContain('claude mcp add --scope user swarm-orchestrator');

    const globalAgy = installIntegration({
      target: 'agy',
      repoRoot,
      scope: 'global',
      globalConfigDir: join(globalDir, 'gemini'),
    });
    expect(globalAgy.files).toHaveLength(3);
    const globalAgyMcp = JSON.parse(
      readFileSync(join(globalDir, 'gemini', 'plugins', 'swarmcli', 'mcp_config.json'), 'utf8'),
    );
    expect(globalAgyMcp.mcpServers['swarm-orchestrator'].args).toEqual([
      expect.stringMatching(/host-bin\.js$/),
    ]);
  });

  it('supports `swarm integrate all --dry-run --json` via CLI without mutating workspace', () => {
    const repoRoot = createTempDir('swarm-int-cli-');
    const res = spawnSync(
      process.execPath,
      [resolve('dist/cli.js'), 'integrate', 'all', '--dry-run', '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.target).toBe('all');
    expect(parsed.files.length).toBeGreaterThanOrEqual(8);
    expect(existsSync(join(repoRoot, '.mcp.json'))).toBe(false);
  });
});
