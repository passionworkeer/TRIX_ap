// Offline migration only. Run against a disposable copy of a complete backup.
// The service still reads blobs and export jobs directly from that directory.
import {
  linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const usage = 'Usage: node migrate.js --backup-dir <offline-copy-of-canvas-data>';
const tables = ['projects', 'nodes', 'edges', 'files', 'sessions'];
const references = {
  nodes: { parent_node_id: 'nodes', file_id: 'files', session_id: 'sessions' },
  edges: { source_node_id: 'nodes', target_node_id: 'nodes' },
  files: { node_id: 'nodes' },
  sessions: { node_id: 'nodes', parent_node_id: 'nodes' },
};
const decoder = new TextDecoder('utf-8', { fatal: true });

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function field(data, key, extra) {
  const camel = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
  const keys = [key, camel, extra].filter(name => name && Object.hasOwn(data, name));
  if (!keys.length) return undefined;
  const value = data[keys[0]];
  check(keys.every(name => isDeepStrictEqual(value, data[name])), 'conflicting aliases for ' + key);
  return value;
}

function readJson(path) {
  check(lstatSync(path).isFile(), 'expected a regular JSON file');
  const bytes = readFileSync(path);
  let record;
  try {
    record = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error('invalid UTF-8 or JSON');
  }
  check(record && typeof record === 'object' && !Array.isArray(record), 'expected a JSON object');
  return record;
}

function externalUrl(url) {
  return URL.canParse(url) && ['http:', 'https:'].includes(new URL(url).protocol);
}

function checkMedia(root, file) {
  const name = file.stored_filename;
  if (name == null) {
    // Older external-only attachments have no local bytes. Never fetch them.
    file.url ??= file.source_url;
    check(externalUrl(file.url), 'missing stored_filename or external URL');
    return;
  }
  check(/^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..',
    'invalid stored_filename');
  const blobs = join(root, 'blobs');
  check(lstatSync(blobs, { throwIfNoEntry: false })?.isDirectory(), 'missing blobs directory');
  const blob = lstatSync(join(blobs, name), { throwIfNoEntry: false });
  check(blob?.isFile(), 'missing media blobs/' + name);
  check(file.size == null || file.size === blob.size, 'size differs from blobs/' + name);
  file.size = blob.size;
  const localUrl = '/media/files/' + name;
  file.url ??= localUrl;
  check(file.url === localUrl || externalUrl(file.url), 'url differs from stored_filename');
}

function normalizeRow(table, columns, data, path, project) {
  const row = {};
  for (const key of columns) {
    const extra = key === 'id' ? table.slice(0, -1) + 'Id' : key === 'source_url' ? 'external_url' : null;
    let value = field(data, key, extra) ?? null;
    if (key === 'messages' || key === 'result_urls') {
      value ??= [];
      check(Array.isArray(value), key + ' must be an array');
      if (key === 'result_urls') check(value.every(url => typeof url === 'string'), 'invalid result_urls');
      value = JSON.stringify(value);
    } else if (key === 'x' || key === 'y') {
      value ??= 0;
      check(Number.isFinite(value), 'invalid coordinate ' + key);
    } else if (key === 'size' || key === 'scene_id') {
      if (typeof value === 'string' && /^-?\d+$/.test(value)) value = Number(value);
      check(value == null || (Number.isSafeInteger(value) && (key !== 'size' || value >= 0)), 'invalid ' + key);
    } else {
      if (key === 'task_id' && Number.isSafeInteger(value)) value = String(value);
      check(value == null || typeof value === 'string', 'invalid ' + key);
    }
    row[key] = value;
  }
  row.user_id ??= project?.owner ?? 'default_user';
  check(row.user_id.trim() && (!project || row.user_id === project.owner), 'invalid or mismatched user_id');
  row.created_at ??= row.updated_at ?? lstatSync(path).mtime.toISOString();
  row.updated_at ??= row.created_at;
  if (table === 'projects') row.name ??= 'Untitled project';
  if (table === 'nodes' || table === 'sessions') {
    row.media_type ??= 'image';
    row.status ??= table === 'nodes' ? 'pending' : 'queued';
  }
  if (table === 'edges') row.edge_type ??= 'scene_order';
  return row;
}

// The old project arrays determine membership and insertion order. Some older
// dumps omit an array entirely; only in that case rely on the child's project_id.
function projectIndex(data, owner) {
  const indexes = {};
  for (const table of tables.slice(1)) {
    const key = table.slice(0, -1) + '_ids';
    const ids = field(data, key);
    if (ids === undefined) continue;
    check(Array.isArray(ids) && ids.every(id => typeof id === 'string')
      && new Set(ids).size === ids.length, 'invalid ' + key);
    indexes[table] = new Set(ids);
  }
  return { owner, indexes };
}

function importTable(db, root, table, projects) {
  const dir = join(root, table);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  check(!info || info.isDirectory(), 'expected a directory for ' + table);
  const files = new Set(info ? readdirSync(dir).filter(file => file.endsWith('.json')).sort() : []);
  const count = files.size;
  const key = table.slice(0, -1) + '_ids';
  // Table names are fixed here and columns come from the fresh db.js schema.
  const columns = db.pragma('table_info(' + table + ')').map(column => column.name);
  const insert = db.prepare('INSERT INTO ' + table + ' (' + columns.join(',') +
    ') VALUES (' + columns.map(name => '@' + name).join(',') + ')');

  function add(file, expectedProject) {
    try {
      const path = join(dir, file);
      const data = readJson(path);
      const projectId = table === 'projects' ? undefined : field(data, 'project_id');
      const project = projects.get(projectId);
      if (table !== 'projects') {
        check(project, 'missing project_id or project');
        check(expectedProject === projectId || (!expectedProject && !project.indexes[table]),
          'inconsistent project ' + key);
      }
      const row = normalizeRow(table, columns, data, path, project);
      check(row.id && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(row.id)
        && row.id + '.json' === file, 'invalid id or filename mismatch');
      if (table === 'projects') projects.set(row.id, projectIndex(data, row.user_id));
      if (table === 'files') checkMedia(root, row);
      insert.run(row);
    } catch (error) {
      throw new Error(join(table, file) + ': ' + error.message);
    }
  }

  if (table !== 'projects') {
    for (const [projectId, project] of projects) {
      for (const id of project.indexes[table] ?? []) {
        const file = id + '.json';
        check(files.delete(file), 'projects/' + projectId + '.json: missing or duplicate ' + key + ' entry ' + id);
        add(file, projectId);
      }
    }
  }
  for (const file of files) add(file);
  return count;
}

function checkResultUrls(db) {
  // Multiple nodes can share one file row, but two owners of a blob would
  // allow deleting one attachment to remove the other's bytes.
  const owners = new Map();
  for (const file of db.prepare('SELECT id, project_id, stored_filename FROM files WHERE stored_filename IS NOT NULL').iterate()) {
    check(!owners.has(file.stored_filename), 'files/' + file.id + '.json: duplicate stored_filename');
    owners.set(file.stored_filename, file.project_id);
  }
  for (const [table, key] of [['nodes', 'result_url'], ['sessions', 'result_urls']]) {
    const query = db.prepare('SELECT id, project_id, ' + key + ' FROM ' + table);
    for (const row of query.iterate()) {
      const urls = table === 'nodes' ? [row.result_url] : JSON.parse(row.result_urls);
      for (const url of urls) {
        const local = /^\/?media\/files\/([^?#]*)/.exec(url);
        if (!local) continue;
        check(owners.get(local[1]) === row.project_id,
          table + '/' + row.id + '.json: missing or cross-project media in ' + key);
      }
    }
  }
}

// SQLite only enforces some of these links and does not enforce project ownership.
function checkReferences(db) {
  for (const [table, fields] of Object.entries(references)) {
    for (const [key, target] of Object.entries(fields)) {
      const invalid = db.prepare('SELECT child.id FROM ' + table + ' child LEFT JOIN ' + target +
        ' parent ON parent.id = child.' + key + ' AND parent.project_id = child.project_id' +
        ' WHERE child.' + key + ' IS NOT NULL AND parent.id IS NULL LIMIT 1').get();
      if (invalid) throw new Error(table + '/' + invalid.id + '.json: missing or cross-project ' + key);
    }
  }
  checkResultUrls(db);
  check(!db.pragma('foreign_key_check').length, 'foreign key check failed');
  check(db.pragma('quick_check', { simple: true }) === 'ok', 'SQLite consistency check failed');
}

function checkDestination(root) {
  for (const name of ['canvas.sqlite', 'canvas.sqlite-wal', 'canvas.sqlite-shm', 'canvas.sqlite-journal']) {
    check(!lstatSync(join(root, name), { throwIfNoEntry: false }), 'refusing to overwrite ' + name);
  }
}

async function migrate(root) {
  check(lstatSync(root).isDirectory(), 'expected an offline backup directory');
  checkDestination(root);
  const stage = mkdtempSync(join(root, '.canvas-import-'));
  const counts = {};
  try {
    // db.js opens the database as an import side effect. Bind only this child
    // process to staging before loading it. Never load server.js or poll tasks.
    process.env.CANVAS_DATA_DIR = stage;
    const { default: db } = await import('./db.js');
    try {
      // Publish a self-contained database with no WAL sidecar.
      check(db.pragma('journal_mode = DELETE', { simple: true }) === 'delete', 'cannot disable WAL');
      db.transaction(() => {
        db.pragma('defer_foreign_keys = ON');
        const projects = new Map();
        for (const table of tables) {
          counts[table] = importTable(db, root, table, projects);
          check(counts.projects, 'no projects found in backup');
        }
        checkReferences(db);
      }).immediate();
    } finally {
      db.close();
    }
    checkDestination(root);
    // Same filesystem, atomic and exclusive. Unlike rename(), link() cannot
    // silently replace a database created while the import was in progress.
    linkSync(join(stage, 'canvas.sqlite'), join(root, 'canvas.sqlite'));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log('Imported into ' + join(root, 'canvas.sqlite'), counts);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
  } else if (args.length !== 2 || args[0] !== '--backup-dir' || !args[1].trim()) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    try {
      await migrate(resolve(args[1]));
    } catch (error) {
      console.error('Canvas import failed: ' + error.message);
      process.exitCode = 1;
    }
  }
}
