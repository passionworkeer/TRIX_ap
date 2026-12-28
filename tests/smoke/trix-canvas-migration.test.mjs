import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const service = join(root, 'packages/trix-canvas-service');
const packaged = join(root, 'skills/trix-canvas-skill/assets/canvas-service');
const timestamp = '2025-01-02T03:04:05.000Z';

function write(dir, table, id, data) {
  writeFileSync(join(dir, table, id + '.json'), JSON.stringify(data));
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trix-canvas-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['projects', 'nodes', 'edges', 'files', 'sessions', 'blobs', 'export-jobs']) {
    mkdirSync(join(dir, name));
  }
  const common = { project_id: 'p', created_at: timestamp, updated_at: timestamp };
  write(dir, 'projects', 'p', {
    id: 'p', name: '分镜', script_text: '', node_ids: ['b', 'a'], edge_ids: ['link'],
    file_ids: ['asset'], session_ids: ['job'], created_at: timestamp, updated_at: timestamp,
  });
  write(dir, 'nodes', 'a', { ...common, id: 'a', x: 0, y: 23.5, scene_id: 0, prompt: '', file_id: 'asset' });
  write(dir, 'nodes', 'b', {
    ...common, id: 'b', parent_node_id: 'a', media_type: 'video', task_id: 'task-1',
    status: 'generating', aspect: '16:9', style: 'draft', session_id: 'job',
    result_url: '/media/files/asset.jpg', file_id: 'asset',
  });
  write(dir, 'edges', 'link', { ...common, id: 'link', source_node_id: 'a', target_node_id: 'b', edge_type: 'image_to_video' });
  write(dir, 'files', 'asset', {
    ...common, id: 'asset', node_id: 'a', filename: '预览.jpg', stored_filename: 'asset.jpg',
    media_type: 'image', mime_type: 'image/jpeg', size: 4, scene_id: 0,
    url: '/media/files/asset.jpg', source_url: 'https://example.invalid/asset.jpg',
  });
  writeFileSync(join(dir, 'blobs/asset.jpg'), 'demo');
  write(dir, 'sessions', 'job', {
    ...common, id: 'job', node_id: 'b', parent_node_id: 'a', status: 'generating',
    message: '继续', media_type: 'video', task_id: 'task-1', upstream_status: 'processing',
    result_urls: ['/media/files/asset.jpg'], messages: [{ role: 'user', content: '继续' }],
    last_polled_at: timestamp, error: null,
  });
  write(dir, 'export-jobs', 'unchanged', { id: 'unchanged', status: 'running' });
  return dir;
}

function run(dir, base = service, args = ['--backup-dir', dir], envDir = dir) {
  return spawnSync(process.execPath, [join(base, 'migrate.js'), ...args], {
    cwd: dir, env: { ...process.env, CANVAS_DATA_DIR: envDir }, encoding: 'utf8', timeout: 15_000,
  });
}

function checkRejected(dir, pattern) {
  const before = readdirSync(dir).sort();
  const result = run(dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
  assert.deepEqual(readdirSync(dir).sort(), before, 'failed import must not publish a database or leave staging files');
}

function inspect(dir, base, check) {
  const Database = createRequire(join(base, 'package.json'))('better-sqlite3');
  const db = new Database(join(dir, 'canvas.sqlite'), { readonly: true, fileMustExist: true });
  try {
    check(db);
  } finally {
    db.close();
  }
}

for (const [name, base] of [['workspace', service], ['skill', packaged]]) {
  test(name + ' imports an offline copy with media, edge, session and original coordinates', t => {
    const dir = fixture(t);
    const unrelated = join(dir, 'unused-default');
    const result = run(dir, base, ['--backup-dir', '.'], unrelated);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(unrelated), false, 'ignore ambient service paths');
    assert.equal(readFileSync(join(dir, 'blobs/asset.jpg'), 'utf8'), 'demo');
    assert.equal(JSON.parse(readFileSync(join(dir, 'export-jobs/unchanged.json'))).status, 'running');
    assert.equal(JSON.parse(readFileSync(join(dir, 'sessions/job.json'))).status, 'generating');
    inspect(dir, base, db => {
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
      assert.deepEqual(db.prepare('SELECT * FROM projects').get(), {
        id: 'p', user_id: 'default_user', name: '分镜', script_text: '', created_at: timestamp, updated_at: timestamp,
      });
      assert.deepEqual(db.prepare("SELECT user_id, x, y, scene_id, prompt, file_id FROM nodes WHERE id='a'").get(),
        { user_id: 'default_user', x: 0, y: 23.5, scene_id: 0, prompt: '', file_id: 'asset' });
      assert.deepEqual(db.prepare("SELECT parent_node_id, session_id, file_id, result_url FROM nodes WHERE id='b'").get(),
        { parent_node_id: 'a', session_id: 'job', file_id: 'asset', result_url: '/media/files/asset.jpg' });
      assert.deepEqual(db.prepare('SELECT source_node_id, target_node_id, edge_type FROM edges').get(),
        { source_node_id: 'a', target_node_id: 'b', edge_type: 'image_to_video' });
      assert.deepEqual(db.prepare('SELECT node_id, filename, stored_filename, size, scene_id, url FROM files').get(),
        { node_id: 'a', filename: '预览.jpg', stored_filename: 'asset.jpg', size: 4, scene_id: 0, url: '/media/files/asset.jpg' });
      const job = db.prepare('SELECT * FROM sessions').get();
      assert.equal(job.status, 'generating');
      assert.equal(job.task_id, 'task-1');
      assert.equal(job.upstream_status, 'processing');
      assert.equal(job.last_polled_at, timestamp);
      assert.deepEqual(JSON.parse(job.result_urls), ['/media/files/asset.jpg']);
      assert.deepEqual(JSON.parse(job.messages), [{ role: 'user', content: '继续' }]);
    });
  });
}

test('legacy snake_case session history survives an independent node and an empty file', t => {
  const dir = fixture(t);
  // Older generation sessions refer to the node even when its session_id was never set.
  const node = JSON.parse(readFileSync(join(dir, 'nodes/b.json')));
  write(dir, 'nodes', 'b', { ...node, session_id: null });
  const asset = JSON.parse(readFileSync(join(dir, 'files/asset.json')));
  write(dir, 'files', 'asset', { ...asset, size: 0 });
  writeFileSync(join(dir, 'blobs/asset.jpg'), '');
  const result = run(dir);
  assert.equal(result.status, 0, result.stderr);
  inspect(dir, service, db => {
    const session = db.prepare('SELECT * FROM sessions').get();
    assert.equal(session.upstream_status, 'processing');
    assert.equal(session.last_polled_at, timestamp);
    assert.deepEqual(JSON.parse(session.result_urls), ['/media/files/asset.jpg']);
    assert.equal(session.node_id, 'b');
    assert.equal(db.prepare("SELECT session_id FROM nodes WHERE id='b'").pluck().get(), null);
    assert.deepEqual(db.prepare('SELECT size, scene_id FROM files').get(), { size: 0, scene_id: 0 });
    assert.deepEqual(db.prepare('SELECT id FROM nodes ORDER BY rowid').pluck().all(), ['b', 'a']);
  });
});

test('legacy aliases and inherited ownership survive without changing default-user records', t => {
  const dir = fixture(t);
  write(dir, 'projects', 'q', { id: 'q', name: 'Personal', scriptText: '原稿', userId: 'owner', createdAt: timestamp });
  write(dir, 'nodes', 'c', { id: 'c', projectId: 'q', parentNodeId: null, mediaType: 'video', sessionId: 'second' });
  write(dir, 'sessions', 'second', {
    sessionId: 'second', projectId: 'q', nodeId: 'c', resultUrls: [], taskId: 'task-2',
    upstreamStatus: 'error', lastPolledAt: timestamp, status: 'error', error: 'offline',
  });
  const result = run(dir);
  assert.equal(result.status, 0, result.stderr);
  inspect(dir, service, db => {
    assert.deepEqual(db.prepare("SELECT user_id, script_text, created_at FROM projects WHERE id='q'").get(),
      { user_id: 'owner', script_text: '原稿', created_at: timestamp });
    assert.deepEqual(db.prepare("SELECT user_id, project_id, media_type, session_id FROM nodes WHERE id='c'").get(),
      { user_id: 'owner', project_id: 'q', media_type: 'video', session_id: 'second' });
    const job = db.prepare("SELECT * FROM sessions WHERE id='second'").get();
    assert.equal(job.user_id, 'owner');
    assert.equal(job.node_id, 'c');
    assert.equal(job.task_id, 'task-2');
    assert.equal(job.error, 'offline');
    assert.equal(job.last_polled_at, timestamp);
    assert.equal(db.prepare("SELECT count(*) FROM nodes WHERE user_id='default_user'").pluck().get(), 2);
  });
});

test('external media metadata stays external and does not require a local blob', t => {
  const dir = fixture(t);
  const url = 'https://example.invalid/media/files/source.png';
  write(dir, 'projects', 'q', { id: 'q' });
  write(dir, 'files', 'remote', { id: 'remote', project_id: 'q', external_url: url });
  write(dir, 'nodes', 'outside', { id: 'outside', project_id: 'q', file_id: 'remote', result_url: url });
  const result = run(dir);
  assert.equal(result.status, 0, result.stderr);
  inspect(dir, service, db => {
    assert.deepEqual(db.prepare("SELECT stored_filename, source_url, url FROM files WHERE id='remote'").get(),
      { stored_filename: null, source_url: url, url });
  });
});

test('no import on module load, help or implicit environment defaults', t => {
  const dir = fixture(t);
  const moduleUrl = pathToFileURL(join(service, 'migrate.js')).href;
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', 'import ' + JSON.stringify(moduleUrl)], {
    cwd: dir, env: { ...process.env, CANVAS_DATA_DIR: dir }, encoding: 'utf8',
  });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(existsSync(join(dir, 'canvas.sqlite')), false);
  const help = run(dir, service, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--backup-dir/);
  assert.equal(run(dir, service, []).status, 1);
  assert.equal(existsSync(join(dir, 'canvas.sqlite')), false);
});

test('a second invocation never replaces existing records or cascades a project delete', t => {
  const dir = fixture(t);
  const first = run(dir);
  assert.equal(first.status, 0, first.stderr);
  const dbFile = join(dir, 'canvas.sqlite');
  const before = readFileSync(dbFile);
  write(dir, 'projects', 'p', { id: 'p', name: 'different name' });
  rmSync(join(dir, 'nodes/b.json'));
  rmSync(join(dir, 'edges/link.json'));
  rmSync(join(dir, 'sessions/job.json'));
  checkRejected(dir, /canvas\.sqlite/);
  assert.deepEqual(readFileSync(dbFile), before);
  inspect(dir, service, db => {
    assert.equal(db.prepare('SELECT count(*) FROM nodes').pluck().get(), 2);
    assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(), 1);
    assert.equal(db.prepare('SELECT count(*) FROM edges').pluck().get(), 1);
  });
});

test('a malformed late record leaves the source intact and permits a corrected retry', t => {
  const dir = fixture(t);
  const corrupt = join(dir, 'sessions/zz.json');
  writeFileSync(corrupt, '{');
  checkRejected(dir, /sessions[/\\]zz\.json/);
  assert.equal(readFileSync(corrupt, 'utf8'), '{');
  rmSync(corrupt);
  assert.equal(run(dir).status, 0);
});

for (const [description, change, reason] of [
  ['missing project', dir => rmSync(join(dir, 'projects/p.json')), /project/i],
  ['filename mismatch', dir => write(dir, 'nodes', 'a', { id: 'b', project_id: 'p' }), /nodes[/\\]a\.json/],
  ['incomplete project list', dir => write(dir, 'projects', 'p', { id: 'p', node_ids: ['a'] }), /node_ids/],
  ['missing parent', dir => write(dir, 'nodes', 'b', { id: 'b', project_id: 'p', parent_node_id: 'missing' }), /parent_node_id/],
  ['cross-project edge', dir => {
    write(dir, 'projects', 'q', { id: 'q' });
    write(dir, 'nodes', 'c', { id: 'c', project_id: 'q' });
    write(dir, 'edges', 'link', { id: 'link', project_id: 'p', source_node_id: 'a', target_node_id: 'c' });
  }, /target_node_id/],
  ['different owner', dir => write(dir, 'nodes', 'a', { id: 'a', project_id: 'p', user_id: 'other' }), /user_id/],
  ['conflicting aliases', dir => write(dir, 'nodes', 'a', { id: 'a', project_id: 'p', projectId: 'q' }), /project_id/],
  ['missing file reference', dir => write(dir, 'nodes', 'a', { id: 'a', project_id: 'p', file_id: 'absent' }), /file_id/],
  ['missing session', dir => rmSync(join(dir, 'sessions/job.json')), /session_ids/],
  ['orphan session', dir => write(dir, 'sessions', 'job', { id: 'job', project_id: 'p', node_id: 'absent' }), /node_id/],
  ['bad session shape', dir => write(dir, 'sessions', 'job', { id: 'job', project_id: 'p', result_urls: {} }), /result_urls/],
  ['invalid message list', dir => write(dir, 'sessions', 'job', { id: 'job', project_id: 'p', messages: 'lost' }), /messages/],
  ['missing file source', dir => write(dir, 'files', 'asset', { id: 'asset', project_id: 'p' }), /stored_filename/],
  ['duplicate blob owners', dir => {
    write(dir, 'projects', 'q', { id: 'q' });
    write(dir, 'files', 'shared', { id: 'shared', project_id: 'q', stored_filename: 'asset.jpg' });
  }, /stored_filename/],
  ['orphan node result URL', dir => write(dir, 'nodes', 'b', {
    id: 'b', project_id: 'p', result_url: '/media/files/untracked.jpg',
  }), /result_url/],
  ['cross-project session media', dir => {
    write(dir, 'projects', 'q', { id: 'q' });
    write(dir, 'sessions', 'other', {
      id: 'other', project_id: 'q', result_urls: ['https://example.invalid/file.jpg', '/media/files/asset.jpg'],
    });
  }, /result_urls/],
  ['misplaced media', dir => write(dir, 'files', 'asset', { id: 'asset', project_id: 'p', stored_filename: 'nested/asset.jpg' }), /stored_filename/],
  ['incorrect media URL', dir => write(dir, 'files', 'asset', { id: 'asset', project_id: 'p', stored_filename: 'asset.jpg', url: '/media/files/wrong.jpg' }), /url/],
  ['missing media', dir => rmSync(join(dir, 'blobs/asset.jpg')), /asset\.jpg/],
  ['truncated media', dir => writeFileSync(join(dir, 'blobs/asset.jpg'), 'a'), /size/],
  ['incomplete database copy', dir => writeFileSync(join(dir, 'canvas.sqlite-wal'), 'unfinished'), /canvas\.sqlite-wal/],
]) {
  test('rejects ' + description + ' without publishing a partial database', t => {
    const dir = fixture(t);
    change(dir);
    checkRejected(dir, reason);
  });
}
