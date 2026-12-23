import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { buildScopeIgnore } from '../src/extraction';

describe('include names a package in vendor/', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'include-vendor-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  const files = (cg: CodeGraph): string[] =>
    ((cg as any).db.db.prepare("SELECT path FROM files WHERE path LIKE '%.php' ORDER BY path").all() as { path: string }[]).map((r) => r.path);
  const setUp = (include: string[], git: boolean) => {
    write('src/a.php', '<?php function a() {}');
    write('vendor/acme/lib/l.php', '<?php function l() {}');
    write('vendor/acme/lib/vendor/x/y.php', '<?php function y() {}');
    write('vendor/other/o.php', '<?php function o() {}');
    write('plugins/p/p.php', '<?php function p() {}');
    write('plugins/p/vendor/acme/q.php', '<?php function q() {}');
    write('plugins/p/vendor/other/r.php', '<?php function r() {}');
    write('.gitignore', '/vendor/\n/plugins/\n');
    write('codegraph.json', JSON.stringify({ include }));
    if (git) {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      // Installed from source: a checkout of its own.
      execFileSync('git', ['init', '-q'], { cwd: path.join(dir, 'vendor/acme/lib') });
    }
  };

  it.each([true, false])('indexes that package and nothing else there, and follows it in sync (git: %s)', async (git) => {
    setUp(['plugins/', 'vendor/acme/', 'plugins/p/vendor/acme/'], git);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const before = ['plugins/p/p.php', 'plugins/p/vendor/acme/q.php', 'src/a.php', 'vendor/acme/lib/l.php'];
    expect(files(cg)).toEqual(before);
    write('vendor/acme/lib/new.php', '<?php function n() {}');
    write('vendor/other/new.php', '<?php function n2() {}');
    await cg.sync();
    expect(files(cg)).toEqual([...before, 'vendor/acme/lib/new.php']);
    cg.close?.();
    const scope = buildScopeIgnore(dir);
    expect(['vendor/', 'vendor/acme/', 'vendor/acme/lib/new.php'].map((p) => scope.ignores(p))).toEqual([false, false, false]);
    expect(['vendor/other/', 'vendor/other/o.php', 'vendor/acme/lib/vendor/x/y.php'].map((p) => scope.ignores(p))).toEqual([true, true, true]);
  });

  it('keeps vendor/ out under a broad pattern', async () => {
    setUp(['plugins/', 'vendor/', '**/*.php'], true);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    expect(files(cg)).toEqual(['plugins/p/p.php', 'src/a.php']);
    cg.close?.();
  });
});
