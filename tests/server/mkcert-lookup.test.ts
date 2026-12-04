import { describe, expect, it } from 'vitest';
import { findExecutableOnPath } from '@/server/mkcert.js';

// `where.exe mkcert` searches the current directory before PATH, so starting
// dev-oidc inside a repository that contains mkcert.exe used to run that
// file. The lookup now walks PATH itself; these tests drive it with an
// injected platform, environment and file check so they run on any OS.

function fakeFiles(files: string[]): {
  isExecutableFile: (candidate: string) => Promise<boolean>;
  checked: string[];
} {
  const checked: string[] = [];
  return {
    checked,
    isExecutableFile: async (candidate) => {
      checked.push(candidate);
      return files.includes(candidate);
    },
  };
}

describe('findExecutableOnPath on Windows', () => {
  it('never looks in the current directory, even when PATH names it', async () => {
    const files = fakeFiles(['C:\\repo\\mkcert.exe', 'C:\\tools\\mkcert.exe']);
    const found = await findExecutableOnPath('mkcert', {
      platform: 'win32',
      cwd: 'C:\\repo',
      env: { PATH: '.;C:\\repo;C:\\Repo\\;C:\\tools', PATHEXT: '.exe' },
      isExecutableFile: files.isExecutableFile,
    });
    expect(found).toBe('C:\\tools\\mkcert.exe');
    expect(files.checked.some((p) => p.toLowerCase().startsWith('c:\\repo'))).toBe(false);
  });

  it('skips empty and relative PATH entries', async () => {
    const files = fakeFiles(['bin\\mkcert.exe', 'C:\\tools\\mkcert.exe']);
    const found = await findExecutableOnPath('mkcert', {
      platform: 'win32',
      cwd: 'C:\\repo',
      env: { PATH: ';bin;C:relative;C:\\tools', PATHEXT: '.exe' },
      isExecutableFile: files.isExecutableFile,
    });
    expect(found).toBe('C:\\tools\\mkcert.exe');
    expect(files.checked).toEqual(['C:\\tools\\mkcert.exe']);
  });

  it('tries every PATHEXT extension in order and accepts quoted entries', async () => {
    const files = fakeFiles(['C:\\Program Files\\mkcert\\mkcert.CMD']);
    const found = await findExecutableOnPath('mkcert', {
      platform: 'win32',
      cwd: 'C:\\repo',
      env: { Path: '"C:\\Program Files\\mkcert"', PATHEXT: '.COM;.EXE;.CMD' },
      isExecutableFile: files.isExecutableFile,
    });
    expect(found).toBe('C:\\Program Files\\mkcert\\mkcert.CMD');
    expect(files.checked).toEqual([
      'C:\\Program Files\\mkcert\\mkcert.COM',
      'C:\\Program Files\\mkcert\\mkcert.EXE',
      'C:\\Program Files\\mkcert\\mkcert.CMD',
    ]);
  });

  it('falls back to the standard extensions when PATHEXT is unset', async () => {
    const files = fakeFiles(['C:\\tools\\mkcert.EXE']);
    const found = await findExecutableOnPath('mkcert', {
      platform: 'win32',
      cwd: 'C:\\repo',
      env: { PATH: 'C:\\tools' },
      isExecutableFile: files.isExecutableFile,
    });
    expect(found).toBe('C:\\tools\\mkcert.EXE');
  });

  it('returns null when no PATH entry holds the binary', async () => {
    const found = await findExecutableOnPath('mkcert', {
      platform: 'win32',
      cwd: 'C:\\repo',
      env: { PATH: 'C:\\tools', PATHEXT: '.EXE' },
      isExecutableFile: fakeFiles([]).isExecutableFile,
    });
    expect(found).toBeNull();
  });
});

describe('findExecutableOnPath on POSIX', () => {
  it('walks PATH with ":" and no extensions, skipping relative entries and the cwd', async () => {
    const files = fakeFiles(['/repo/mkcert', 'bin/mkcert', '/usr/local/bin/mkcert']);
    const found = await findExecutableOnPath('mkcert', {
      platform: 'linux',
      cwd: '/repo',
      env: { PATH: ':/repo:.:bin:/usr/bin:/usr/local/bin' },
      isExecutableFile: files.isExecutableFile,
    });
    expect(found).toBe('/usr/local/bin/mkcert');
    expect(files.checked).toEqual(['/usr/bin/mkcert', '/usr/local/bin/mkcert']);
  });

  it('returns null when PATH is unset', async () => {
    const found = await findExecutableOnPath('mkcert', {
      platform: 'linux',
      cwd: '/repo',
      env: {},
      isExecutableFile: fakeFiles(['/usr/bin/mkcert']).isExecutableFile,
    });
    expect(found).toBeNull();
  });
});
