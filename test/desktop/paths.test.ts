import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  isValidThemeChoice,
  mapThemeChoiceToNativeSource,
  readDesktopPrefs,
  resolveDesktopPrefsPath,
  resolveElectronHomeDir,
  resolveShellBackgroundColor,
  writeDesktopPrefs,
  type DesktopThemeChoice,
} from '../../src/electron/paths.js';
import { createTempHomeDir, removeTempDir, withTempEnv } from '../helpers/serverTestEnv.js';

describe('S5-1: src/electron/paths.ts', () => {
  const tempDirs: string[] = [];

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await removeTempDir(dir);
    }
  });

  describe('resolveElectronHomeDir precedence', () => {
    it('prefers TSUBASA_HOME over !isPackaged, portable markers, and userDataPath', () => {
      const root = allocTempDir('tsubasa-epaths-env-');
      const envHome = path.join(root, 'env-home');
      const execDir = path.join(root, 'exec');
      const userDataPath = path.join(root, 'userdata');
      const packageRoot = path.join(root, 'pkg');
      fs.mkdirSync(execDir, { recursive: true });
      fs.writeFileSync(path.join(execDir, '.portable'), '', 'utf8');

      withTempEnv({ TSUBASA_HOME: `  ${envHome}  ` }, () => {
        const devResolved = resolveElectronHomeDir({
          isPackaged: false,
          execPath: path.join(execDir, 'tsubasa.exe'),
          userDataPath,
          packageRoot,
        });
        assert.equal(devResolved, path.resolve(envHome));

        const packagedResolved = resolveElectronHomeDir({
          isPackaged: true,
          execPath: path.join(execDir, 'tsubasa.exe'),
          userDataPath,
          packageRoot,
        });
        assert.equal(packagedResolved, path.resolve(envHome));
      });
    });

    it('falls through when TSUBASA_HOME is unset or whitespace-only and uses packageRoot when unpackaged', () => {
      const root = allocTempDir('tsubasa-epaths-dev-');
      const execDir = path.join(root, 'exec');
      const userDataPath = path.join(root, 'userdata');
      const packageRoot = path.join(root, 'pkg');
      fs.mkdirSync(execDir, { recursive: true });
      fs.writeFileSync(path.join(execDir, '.portable'), '', 'utf8');

      withTempEnv({ TSUBASA_HOME: undefined }, () => {
        const resolved = resolveElectronHomeDir({
          isPackaged: false,
          execPath: path.join(execDir, 'electron.exe'),
          userDataPath,
          packageRoot,
        });
        assert.equal(resolved, path.resolve(packageRoot));
      });

      withTempEnv({ TSUBASA_HOME: '   \t  ' }, () => {
        const resolved = resolveElectronHomeDir({
          isPackaged: false,
          execPath: path.join(execDir, 'electron.exe'),
          userDataPath,
          packageRoot,
        });
        assert.equal(resolved, path.resolve(packageRoot));
      });
    });

    it('uses execDir when packaged and any portable marker (.portable, data, or .oauths) exists', () => {
      const markers: Array<{ name: string; kind: 'file' | 'dir' }> = [
        { name: '.portable', kind: 'file' },
        { name: 'data', kind: 'dir' },
        { name: '.oauths', kind: 'dir' },
      ];

      withTempEnv({ TSUBASA_HOME: undefined }, () => {
        for (const marker of markers) {
          const root = allocTempDir(`tsubasa-epaths-marker-${marker.name.replace('.', '')}-`);
          const execDir = path.join(root, 'portable-app');
          const userDataPath = path.join(root, 'userdata');
          const packageRoot = path.join(root, 'pkg');
          fs.mkdirSync(execDir, { recursive: true });

          const markerPath = path.join(execDir, marker.name);
          if (marker.kind === 'dir') {
            fs.mkdirSync(markerPath, { recursive: true });
          } else {
            fs.writeFileSync(markerPath, '', 'utf8');
          }

          const resolved = resolveElectronHomeDir({
            isPackaged: true,
            execPath: path.join(execDir, 'Tsubasa.exe'),
            userDataPath,
            packageRoot,
          });
          assert.equal(
            resolved,
            path.resolve(execDir),
            `Expected packaged app with marker '${marker.name}' to resolve to execDir`
          );
        }
      });
    });

    it('falls back to userDataPath when packaged and no portable markers exist', () => {
      const root = allocTempDir('tsubasa-epaths-userdata-');
      const execDir = path.join(root, 'installed-app');
      const userDataPath = path.join(root, 'AppData', 'Tsubasa~ Cloud');
      const packageRoot = path.join(root, 'pkg');
      fs.mkdirSync(execDir, { recursive: true });

      withTempEnv({ TSUBASA_HOME: undefined }, () => {
        const resolved = resolveElectronHomeDir({
          isPackaged: true,
          execPath: path.join(execDir, 'Tsubasa.exe'),
          userDataPath,
          packageRoot,
        });
        assert.equal(resolved, path.resolve(userDataPath));
      });
    });
  });

  describe('readDesktopPrefs and writeDesktopPrefs', () => {
    it('roundtrips valid theme choices and persists under data/desktop-prefs.json', () => {
      const homeDir = allocTempDir('tsubasa-epaths-prefs-');
      const expectedPath = path.join(homeDir, 'data', 'desktop-prefs.json');
      assert.equal(resolveDesktopPrefsPath(homeDir), expectedPath);

      assert.deepEqual(readDesktopPrefs(homeDir), { themeChoice: 'auto' });

      const choices: DesktopThemeChoice[] = ['dark', 'light', 'auto'];
      for (const choice of choices) {
        writeDesktopPrefs(homeDir, { themeChoice: choice });
        assert.equal(fs.existsSync(expectedPath), true);
        const raw = fs.readFileSync(expectedPath, 'utf8');
        assert.deepEqual(JSON.parse(raw), { themeChoice: choice });
        assert.deepEqual(readDesktopPrefs(homeDir), { themeChoice: choice });
      }
    });

    it('falls back to auto on corrupt JSON, invalid themeChoice, non-object JSON, or directory path', () => {
      const homeDir = allocTempDir('tsubasa-epaths-corrupt-');
      const prefsPath = resolveDesktopPrefsPath(homeDir);
      fs.mkdirSync(path.dirname(prefsPath), { recursive: true });

      const invalidPayloads = [
        '{broken json',
        '',
        'null',
        '"dark"',
        '123',
        '[]',
        '{}',
        JSON.stringify({ themeChoice: 'sepia' }),
        JSON.stringify({ themeChoice: 'DARK' }),
        JSON.stringify({ themeChoice: 42 }),
      ];

      for (const payload of invalidPayloads) {
        fs.writeFileSync(prefsPath, payload, 'utf8');
        assert.deepEqual(
          readDesktopPrefs(homeDir),
          { themeChoice: 'auto' },
          `Expected fallback to auto for payload: ${payload}`
        );
      }

      fs.rmSync(prefsPath, { force: true });
      fs.mkdirSync(prefsPath, { recursive: true });
      assert.deepEqual(readDesktopPrefs(homeDir), { themeChoice: 'auto' });
    });

    it('warns and does not throw when desktop-prefs.json cannot be persisted', () => {
      const homeDir = allocTempDir('tsubasa-epaths-writefail-');
      fs.writeFileSync(path.join(homeDir, 'data'), 'not-a-directory', 'utf8');

      const warnings: unknown[][] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args);
      };

      try {
        assert.doesNotThrow(() => {
          writeDesktopPrefs(homeDir, { themeChoice: 'dark' });
        });
        assert.equal(warnings.length, 1);
        assert.match(String(warnings[0][0]), /desktop-prefs\.json/);
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  describe('theme helpers and resolveShellBackgroundColor', () => {
    it('validates theme choices and maps them to Electron nativeTheme sources', () => {
      assert.equal(isValidThemeChoice('auto'), true);
      assert.equal(isValidThemeChoice('light'), true);
      assert.equal(isValidThemeChoice('dark'), true);

      for (const invalid of ['', 'system', 'LIGHT', 'DARK', null, undefined, 0, true, {}]) {
        assert.equal(isValidThemeChoice(invalid), false);
      }

      assert.equal(mapThemeChoiceToNativeSource('light'), 'light');
      assert.equal(mapThemeChoiceToNativeSource('dark'), 'dark');
      assert.equal(mapThemeChoiceToNativeSource('auto'), 'system');
    });

    it('resolves light, dark, and system-following shell background colors', () => {
      assert.equal(resolveShellBackgroundColor('light', false), '#eef2ec');
      assert.equal(resolveShellBackgroundColor('light', true), '#eef2ec');
      assert.equal(resolveShellBackgroundColor('dark', false), '#0b1412');
      assert.equal(resolveShellBackgroundColor('dark', true), '#0b1412');
      assert.equal(resolveShellBackgroundColor('auto', false), '#eef2ec');
      assert.equal(resolveShellBackgroundColor('auto', true), '#0b1412');
    });
  });
});
