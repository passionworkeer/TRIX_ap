import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getFreePort } from '../helpers/canvas-test-env.mjs';
import { PYTHON_EXE } from '../helpers/python.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const scripts = join(root, 'skills/trix-canvas-skill/scripts');
const service = join(root, 'packages/trix-canvas-service');
const bundled = join(root, 'skills/trix-canvas-skill/assets/canvas-service');

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'canvas-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir, subdir, file, data) {
  mkdirSync(join(dir, subdir), { recursive: true });
  writeFileSync(join(dir, subdir, file), data);
}

function seed(dir) {
  write(dir, 'projects', 'film.json', JSON.stringify({
    id: 'film', name: '旧工程', script_text: '', node_ids: ['z', 'a'], session_ids: ['z', 'a'],
  }));
  for (const id of ['a', 'z']) {
    write(dir, 'nodes', id + '.json', JSON.stringify({
      id, project_id: 'film', x: id === 'a' ? 0 : 24, y: 5, scene_id: 0, prompt: '', style: '', task_id: '', status: 'completed',
    }));
    write(dir, 'sessions', id + '.json', JSON.stringify({
      id, project_id: 'film', node_id: id, status: 'completed', messages: [{ content: id }], media_type: 'image',
    }));
  }
}

function serve(dir, base, port, config = {}) {
  const env = { ...process.env, CANVAS_HOST: '127.0.0.1', CANVAS_PORT: String(port),
    CANVAS_BASE_URL: 'http://127.0.0.1:' + port, CANVAS_EXPORT_DIR: join(dir, 'exports'),
    CANVAS_SESSION_BACKGROUND_REFRESH: 'false', CANVAS_REQUIRE_AUTH: 'false' };
  delete env.CANVAS_DATA_DIR;
  return spawn(process.execPath, [join(base, 'server.js')], {
    env: { ...env, ...config }, cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
  });
}

for (const [name, base] of [['repo', service], ['packaged', bundled]]) {
  test(name + ' reads migrated records in project order from the .env media directory', async t => {
    const dir = temporary(t);
    const copied = join(dir, 'copy');
    seed(copied);
    const migrated = spawnSync(process.execPath, [join(base, 'migrate.js'), '--backup-dir', copied], { cwd: dir, encoding: 'utf8' });
    assert.equal(migrated.status, 0, migrated.stderr);
    writeFileSync(join(dir, '.env'), 'CANVAS_DATA_DIR=./copy\n');
    const port = await getFreePort();
    const child = serve(dir, base, port);
    const done = once(child, 'exit');
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    try {
      const url = 'http://127.0.0.1:' + port + '/api/projects';
      let response;
      for (let i = 0; i < 150 && child.exitCode === null; i++) {
        try { response = await fetch(url); break; }
        catch { await new Promise(resolve => setTimeout(resolve, 50)); }
      }
      assert.equal(response?.status, 200, errors);
      const { data } = await response.json();
      assert.equal(data.length, 1);
      assert.equal(data[0].name, '旧工程');
      assert.equal(data[0].nodeCount, 2);
      assert.equal(data[0].edgeCount, 0);
      assert.equal(data[0].fileCount, 0);
      assert.equal(data[0].sessionCount, 2);
      assert.deepEqual(data[0].sessions, ['z', 'a'].map(id => ({
        id, status: 'completed', mediaType: 'image', media_type: 'image',
      })));
      const detail = (await (await fetch(url + '/film')).json()).data;
      assert.deepEqual(detail.node_ids, ['z', 'a']);
      assert.deepEqual(detail.nodes.map(node => [node.id, node.x, node.sceneId]), [['z', 24, 0], ['a', 0, 0]]);
      assert.deepEqual(detail.sessions.map(session => session.messages[0].content), ['z', 'a']);
      assert.equal(existsSync(join(dir, 'data/canvas.sqlite')), false);
      assert.equal(detail.script_text, '');
      const patch = await fetch(url + '/film', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '改名' }) });
      assert.equal(patch.status, 200);
      const moved = await fetch('http://127.0.0.1:' + port + '/api/nodes/z', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 0 }),
      });
      assert.equal(moved.status, 200);
      const reloaded = (await (await fetch(url + '/film')).json()).data;
      assert.equal(reloaded.name, '改名');
      assert.equal(reloaded.nodes[0].x, 0);
      assert.equal(reloaded.nodes[0].scene_id, 0);
      assert.equal(reloaded.nodes[0].prompt, '');
      assert.equal(reloaded.nodes[0].style, '');
      assert.equal(reloaded.nodes[0].task_id, '');
      assert.equal(reloaded.script_text, '');
      assert.deepEqual(reloaded.node_ids, ['z', 'a']);
    } finally {
      if (child.exitCode === null) child.kill();
      await done;
    }
  });
}

test('opening an unmigrated directory leaves the JSON usable and does not publish an empty database', t => {
  const dir = temporary(t);
  seed(dir);
  const probe = spawnSync(process.execPath, [join(service, 'db.js')], {
    cwd: dir, env: { ...process.env, CANVAS_DATA_DIR: dir }, encoding: 'utf8',
  });
  assert.equal(probe.status, 1);
  assert.match(probe.stderr, /migrate\.js --backup-dir/);
  assert.equal(existsSync(join(dir, 'canvas.sqlite')), false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'projects/film.json'))).name, '旧工程');
});

test('a skill refresh cannot discard a workspace containing runtime data or configuration', t => {
  const dir = temporary(t);
  const target = join(dir, 'skills/trix-canvas-skill');
  write(target, 'runtime/data/blobs', 'saved.txt', 'preserve');
  write(target, 'assets/canvas-service', '.env', 'CANVAS_PORT=8252');
  const old = spawnSync(PYTHON_EXE, [join(scripts, 'install_openclaw_skill.py'), '--workspace', dir], { cwd: dir, encoding: 'utf8' });
  assert.equal(readFileSync(join(target, 'runtime/data/blobs/saved.txt'), 'utf8'), 'preserve');
  assert.equal(readFileSync(join(target, 'assets/canvas-service/.env'), 'utf8'), 'CANVAS_PORT=8252');
  assert.equal(old.status, 1);
  assert.match(JSON.parse(old.stdout).error, /runtime/);
});

test('old express-only folders must not pass the skill dependency check', t => {
  const dir = temporary(t);
  mkdirSync(join(dir, 'node_modules/express'), { recursive: true });
  const code = `
import sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import _paths
with patch.object(_paths.shutil, "which", return_value=None):
    try:
        _paths.ensure_canvas_node_runtime(Path.cwd())
    except RuntimeError as exc:
        assert "npm" in str(exc), exc
    else:
        raise AssertionError("old installation passed")
`;
  const result = spawnSync(PYTHON_EXE, ['-c', code, scripts], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('the skill keeps an earlier installation and does not copy a developer runtime', t => {
  const dir = temporary(t);
  const target = join(dir, 'skills/trix-canvas-skill');
  write(target, 'custom', 'note.txt', 'a local change');
  const result = spawnSync(PYTHON_EXE, [join(scripts, 'install_openclaw_skill.py'), '--workspace', dir], {
    cwd: dir, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).installed_to, target);
  const old = result.stderr.match(/Previous installation retained at (.+)/)?.[1];
  assert.ok(old);
  assert.equal(readFileSync(join(old, 'custom/note.txt'), 'utf8'), 'a local change');
  assert.equal(existsSync(join(target, 'assets/canvas-service/node_modules')), false);
  assert.equal(existsSync(join(target, 'runtime')), false);
  assert.equal(existsSync(join(target, 'scripts/check_node_runtime.cjs')), true);
});

test('both local service distributions can actually open native SQLite', () => {
  for (const base of [service, bundled]) {
    const result = spawnSync(process.execPath, [join(scripts, 'check_node_runtime.cjs'), base], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('a .env-only path cannot silently hide a previous working-directory database', async t => {
  const dir = temporary(t);
  const previous = join(dir, 'data');
  seed(previous);
  const migrated = spawnSync(process.execPath, [join(service, 'migrate.js'), '--backup-dir', previous], { cwd: dir, encoding: 'utf8' });
  assert.equal(migrated.status, 0, migrated.stderr);
  const original = readFileSync(join(previous, 'canvas.sqlite'));
  writeFileSync(join(dir, '.env'), 'CANVAS_DATA_DIR=./other\n');
  const child = serve(dir, service, await getFreePort());
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    assert.match(errors, /CANVAS_DATA_DIR/);
    assert.equal(existsSync(join(dir, 'other/canvas.sqlite')), false);
    assert.deepEqual(readFileSync(join(previous, 'canvas.sqlite')), original);
  } finally {
    clearTimeout(timer);
  }
});

test('relative data paths survive a launcher directory change and a child error stays nonzero', t => {
  const dir = temporary(t);
  const code = `
import os, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import start_canvas
with patch("check_env.check_all", return_value=[]), \\
     patch.object(start_canvas, "ensure_canvas_node_runtime"), \\
     patch.object(start_canvas.subprocess, "Popen") as child:
    child.return_value.wait.return_value = 23
    code = start_canvas.start()
    env = child.call_args.kwargs["env"]
    assert env["CANVAS_DATA_DIR"] == str(Path("relative-data").resolve()), env["CANVAS_DATA_DIR"]
    assert env["CANVAS_EXPORT_DIR"] == str(Path("relative-export").resolve()), env["CANVAS_EXPORT_DIR"]
    assert code == 23, code
`;
  const result = spawnSync(PYTHON_EXE, ['-c', code, scripts], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, CANVAS_DATA_DIR: 'relative-data', CANVAS_EXPORT_DIR: 'relative-export' } });
  assert.equal(result.status, 0, result.stderr);
});
