import { test, expect, type Page } from '@playwright/test';

import { createCanvasTestEnvironment, FIXTURE_IMAGE_BUFFER } from '../helpers/canvas-test-env.mjs';

test.describe.configure({ mode: 'serial' });

let canvasBase = '';
let env;

async function fetchJson(path: string, init: RequestInit = {}) {
  const response = await fetch(`${canvasBase}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : {},
  };
}

function projectIdFromUrl(url: string): string {
  return new URL(url).searchParams.get('projectId') || '';
}

async function waitForProject(projectId: string, attempts = 180) {
  for (let index = 0; index < attempts; index += 1) {
    const { status, body } = await fetchJson(`/api/projects/${projectId}`);
    if (status === 200 && body?.data) {
      return body.data;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`project ${projectId} not ready`);
}

async function waitForSession(sessionId: string, expected = 'completed', attempts = 180) {
  for (let index = 0; index < attempts; index += 1) {
    const { status, body } = await fetchJson(`/api/session/${sessionId}`);
    if (status === 200 && body?.data?.status === expected) {
      return body.data;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
  }
  throw new Error(`session ${sessionId} did not reach ${expected}`);
}

async function waitForNodeMove(nodeId: string, previousX: number, previousY: number, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    const { status, body } = await fetchJson(`/api/nodes/${nodeId}`);
    if (status === 200) {
      const moved = body.x !== previousX || body.y !== previousY;
      if (moved) {
        return body;
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  }
  throw new Error(`node ${nodeId} position did not change`);
}

test.beforeAll(async () => {
  env = await createCanvasTestEnvironment({ workdirPrefix: 'trix-canvas-e2e-' });
  canvasBase = env.canvasUrl;
});

test.afterAll(async () => {
  if (env) {
    await env.shutdown();
  }
});

async function createProject(page: Page) {
  await page.goto(`${canvasBase}/canvas`, { waitUntil: 'networkidle' });
  const previous = projectIdFromUrl(page.url());
  await page.click('#btn-new-project');
  await expect.poll(() => {
    const id = projectIdFromUrl(page.url());
    return Boolean(id) && id !== previous;
  }, { timeout: 10_000 }).toBe(true);
  await expect(page.locator('#toast')).toHaveText('已创建新项目');
  return projectIdFromUrl(page.url());
}

test('canvas primary workflow: create -> generate -> drag -> refresh still persisted', async ({ page }) => {
  const projectId = await createProject(page);

  await page.click('#leftPanelToggleButton');
  await expect(page.locator('#generateButton')).toBeVisible({ timeout: 10_000 });
  await page.fill('#promptInput', 'A magical forest with glowing mushrooms');
  await page.selectOption('#mediaTypeSelect', 'image');
  await page.selectOption('#aspect-select', '1:1');
  await page.click('#generateButton');

  await expect(page.locator('.node-item')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#sessionCount')).not.toHaveText('0', { timeout: 15_000 });

  const projectSnapshot = await waitForProject(projectId);
  expect(projectSnapshot.sessions.length).toBeGreaterThan(0);
  const sessionId = projectSnapshot.sessions[0].id;
  const nodeId = projectSnapshot.nodes[0].id;
  const originX = projectSnapshot.nodes[0].x;
  const originY = projectSnapshot.nodes[0].y;

  const session = await waitForSession(sessionId, 'completed');
  expect(session.resultUrls.length).toBeGreaterThan(0);

  await page.click('#leftPanelToggleButton');
  const startPoint = await page.evaluate(({ nodeX, nodeY }) => {
    const debugApi = (window as typeof window & {
      __TRIX_CANVAS_DEBUG__?: {
        getMetrics: () => {
          nodeWidth: number;
          headerHeight: number;
          previewHeight: number;
        };
        worldToClient: (worldX: number, worldY: number) => { x: number; y: number };
      };
    }).__TRIX_CANVAS_DEBUG__;
    if (!debugApi) {
      throw new Error('canvas debug api unavailable');
    }
    const metrics = debugApi.getMetrics();
    return debugApi.worldToClient(
      nodeX + metrics.nodeWidth / 2,
      nodeY + metrics.headerHeight + metrics.previewHeight / 2,
    );
  }, { nodeX: originX, nodeY: originY });
  const startX = startPoint.x;
  const startY = startPoint.y;
  const endX = startX + 140;
  const endY = startY + 100;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY);
  await page.mouse.up();

  const movedNode = await waitForNodeMove(nodeId, originX, originY);
  expect(movedNode.x).not.toBe(originX);
  expect(movedNode.y).not.toBe(originY);

  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('#projectName')).not.toHaveText('未载入项目');
  expect(projectIdFromUrl(page.url())).toBe(projectId);

  const { status: nodeStatus, body: nodeAfterReload } = await fetchJson(`/api/nodes/${nodeId}`);
  expect(nodeStatus).toBe(200);
  expect(nodeAfterReload.x).toBe(movedNode.x);
  expect(nodeAfterReload.y).toBe(movedNode.y);
  await page.keyboard.press('f');
  const box = await page.locator('#mycanvas').boundingBox();
  if (!box) throw new Error('canvas not visible after reload');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('#popupPrompt')).toHaveValue('A magical forest with glowing mushrooms');
});

test('canvas upload workflow: create reference node and attach asset', async ({ page }) => {
  const projectId = await createProject(page);

  await page.click('#leftPanelToggleButton');
  await expect(page.locator('#createRefButton')).toBeVisible({ timeout: 10_000 });
  await page.click('#createRefButton');
  await expect(page.locator('.node-item').first()).toBeVisible({ timeout: 10_000 });
  const projectAfterRefNode = await waitForProject(projectId);
  expect(projectAfterRefNode.nodes.length).toBeGreaterThan(0);

  await page.locator('#referenceUploadInput').setInputFiles({
    name: 'reference.png',
    mimeType: 'image/png',
    buffer: FIXTURE_IMAGE_BUFFER,
  });

  await expect(page.locator('#fileCount')).not.toHaveText('0', { timeout: 10_000 });

  const project = await waitForProject(projectId);
  expect(project.files.length).toBeGreaterThan(0);
  expect(project.nodes.some((node: { file_id?: string | null }) => Boolean(node.file_id))).toBeTruthy();
});

async function openNodePair(page: Page) {
  const projectId = await createProject(page);
  const create = async (x: number, y: number) => {
    const { status, body } = await fetchJson('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, x, y, prompt: 'Canvas gesture ' + x, status: 'draft' }),
    });
    expect(status).toBe(201);
    return body;
  };
  const source = await create(100, 120);
  const target = await create(480, 410);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('.node-item')).toHaveCount(2);
  await page.keyboard.press('0');
  const positions = await page.evaluate(({ source, target }) => {
    const api = (window as typeof window & {
      __TRIX_CANVAS_DEBUG__: {
        getMetrics: () => {nodeWidth: number; nodeHeight: number; headerHeight: number; previewHeight: number};
        worldToClient: (x: number, y: number) => { x: number; y: number };
      };
    }).__TRIX_CANVAS_DEBUG__;
    const {nodeWidth, nodeHeight, headerHeight, previewHeight} = api.getMetrics();
    return {
      preview: api.worldToClient(source.x + nodeWidth / 2, source.y + headerHeight + previewHeight / 2),
      out: api.worldToClient(source.x + nodeWidth / 2, source.y + nodeHeight),
      input: api.worldToClient(target.x + nodeWidth / 2, target.y),
    };
  }, { source, target });
  return { projectId, source, target, ...positions };
}

test('preview clicks open details, cancelled drags restore the node, and links survive reload', async ({ page }) => {
  const { projectId, source, target, preview, out, input } = await openNodePair(page);
  await page.mouse.move(preview.x, preview.y);
  await page.mouse.down();
  await page.mouse.move(preview.x + 1, preview.y + 1);
  await page.mouse.up();
  await expect(page.locator('#nodePopup')).toHaveClass(/show/);
  await expect(page.locator('#popupPrompt')).toHaveValue(source.prompt);
  await expect(page.locator('#popupSpinner')).toBeHidden();
  await page.click('#popupClose');

  await page.mouse.move(preview.x, preview.y);
  await page.mouse.down();
  await page.mouse.move(preview.x + 250, preview.y + 80);
  await page.dispatchEvent('#mycanvas', 'pointercancel', {pointerId: 1});
  await page.mouse.up();
  await expect(page.locator('#nodePopup')).not.toHaveClass(/show/);
  await page.mouse.click(preview.x, preview.y);
  await expect(page.locator('#nodePopup')).toHaveClass(/show/);
  await page.click('#popupClose');
  const afterCancel = await fetchJson(`/api/nodes/${source.id}`);
  expect(afterCancel.body).toMatchObject({ x: source.x, y: source.y });

  const connect = async () => {
    await page.mouse.move(out.x, out.y);
    await page.mouse.down();
    await page.mouse.move(input.x, input.y, { steps: 5 });
    await page.mouse.up();
  };
  await connect();
  await expect(page.locator('#edgeCount')).toHaveText('1');
  await connect();
  await expect(page.locator('#toast')).toHaveText('这条连线已存在');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('#edgeCount')).toHaveText('1');
  const project = await waitForProject(projectId);
  expect(project.edges).toHaveLength(1);
  expect(project.edges[0]).toMatchObject({sourceNodeId: source.id, targetNodeId: target.id});
});

test('failed position saves leave the previous position usable', async ({ page }) => {
  const { source, preview } = await openNodePair(page);
  await page.route(`**/api/nodes/${source.id}`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await route.fulfill({ status: 503, json: { error: '模拟写入失败' } });
  });
  await page.mouse.move(preview.x, preview.y);
  await page.mouse.down();
  await page.mouse.move(preview.x + 220, preview.y + 80);
  await page.mouse.up();
  await expect(page.locator('#toast')).toContainText('模拟写入失败');
  await expect(page.locator('#nodePopup')).not.toHaveClass(/show/);
  await page.mouse.click(preview.x, preview.y);
  await expect(page.locator('#nodePopup')).toHaveClass(/show/);
  expect((await fetchJson(`/api/nodes/${source.id}`)).body).toMatchObject({ x: source.x, y: source.y });
});

for (const followUp of ['drop', 'refresh', 'cancel'] as const) {
  test(`slow failed save followed by ${followUp} does not leave a stale position`, async ({ page }) => {
    const { projectId, source, preview } = await openNodePair(page);
    let unblock!: () => void;
    const pending = new Promise<void>(resolve => { unblock = resolve; });
    const writes: { x: number; y: number }[] = [];
    await page.route(`**/api/nodes/${source.id}`, async route => {
      if (route.request().method() === 'PATCH') {
        writes.push(route.request().postDataJSON());
        if (writes.length > 1) return route.continue();
        await pending;
      }
      await route.fulfill({ status: 503, json: { error: '写入暂时失败' } });
    });
    const first = {x: preview.x + 220, y: preview.y + 60};
    try {
      await page.mouse.move(preview.x, preview.y);
      await page.mouse.down();
      await page.mouse.move(first.x, first.y);
      await page.mouse.up();
      await expect.poll(() => writes.length).toBe(1);
      if (followUp === 'refresh') {
        await page.click('#refreshButton');
        await expect(page.locator('#toast')).toHaveText('已刷新');
        await page.route(`**/api/projects/${projectId}`, route => route.abort());
      } else {
        await page.mouse.down();
        await page.mouse.move(first.x + 80, first.y + 50);
        if (followUp === 'drop') await page.mouse.up();
      }
    } finally {
      unblock();
    }
    if (followUp === 'drop') {
      await expect.poll(() => writes.length).toBe(2);
      expect(writes[1].x).toBeGreaterThan(writes[0].x);
      expect(writes[1].y).toBeGreaterThan(writes[0].y);
      await expect(page.locator('#toast')).toHaveText('节点位置已保存');
      expect((await fetchJson(`/api/nodes/${source.id}`)).body).toMatchObject(writes[1]);
    } else {
      await expect(page.locator('#toast')).toContainText('写入暂时失败');
      if (followUp === 'cancel') {
        await page.dispatchEvent('#mycanvas', 'pointercancel', { pointerId: 1 });
        await page.mouse.up();
      }
      await page.mouse.click(preview.x, preview.y);
      await expect(page.locator('#nodePopup')).toHaveClass(/show/);
      await expect(page.locator('#popupPrompt')).toHaveValue(source.prompt);
      expect(writes).toHaveLength(1);
      expect((await fetchJson(`/api/nodes/${source.id}`)).body).toMatchObject({ x: source.x, y: source.y });
    }
  });
}

test('a slow project read and two link gestures create one persistent edge', async ({ page }) => {
  const { projectId, source, target, out, input } = await openNodePair(page);
  // Simulate a note committed just before the refresh, absent from this tab.
  const note = await fetchJson('/api/nodes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, prompt: 'New note', style: 'note', x: 880, y: 270 }),
  });
  expect(note.status).toBe(201);
  let writes = 0;
  let stale = false;
  let finishRead!: () => void;
  let finishWrite!: () => void;
  const read = new Promise<void>(resolve => { finishRead = resolve; });
  const write = new Promise<void>(resolve => { finishWrite = resolve; });
  await page.route(`**/api/projects/${projectId}`, async route => {
    const response = await route.fetch();
    stale = true;
    await read;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.route('**/api/edges', async route => {
    writes++;
    await write;
    await route.continue();
  });
  const connect = async () => {
    await page.mouse.move(out.x, out.y);
    await page.mouse.down();
    await page.mouse.move(input.x, input.y);
    await page.mouse.up();
  };
  try {
    await page.click('#refreshButton');
    await expect.poll(() => stale).toBe(true);
    await connect();
    await expect.poll(() => writes).toBe(1);
    await connect();
    await expect(page.locator('#toast')).toHaveText('正在创建这条连线');
    finishWrite();
    await expect(page.locator('#edgeCount')).toHaveText('1');
  } finally {
    finishWrite();
    finishRead();
  }
  await expect(page.locator('#toast')).toHaveText('已刷新');
  await expect(page.locator('#edgeCount')).toHaveText('1');
  await expect(page.locator('.node-item')).toHaveCount(3);
  expect(writes).toBe(1);
  const project = await waitForProject(projectId);
  expect(project.edges).toHaveLength(1);
  expect(project.edges[0]).toMatchObject({ sourceNodeId: source.id, targetNodeId: target.id });
});

test('returning to a project mid-save displays the confirmed drop', async ({ page }) => {
  const {projectId, preview, source} = await openNodePair(page);
  let release!: () => void;
  let pending = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/nodes/${source.id}`, async route => {
    if (route.request().method() === 'PATCH') {
      pending = true;
      await gate;
    }
    await route.continue();
  });
  const drop = { x: preview.x + 220, y: preview.y + 60 };
  try {
    await page.mouse.move(preview.x, preview.y);
    await page.mouse.down();
    await page.mouse.move(drop.x, drop.y);
    await page.mouse.up();
    await expect.poll(() => pending).toBe(true);
    await page.click('#btn-new-project');
    await expect(page.locator('.node-item')).toHaveCount(0);
    await page.selectOption('#project-select', projectId);
    await expect(page.locator('.node-item')).toHaveCount(2);
  } finally {
    release();
  }
  await expect(page.locator('#toast')).toHaveText('节点位置已保存');
  const saved = await waitForNodeMove(source.id, source.x, source.y);
  const position = await page.evaluate(({ x, y }) => {
    const api = (window as typeof window & {
      __TRIX_CANVAS_DEBUG__: { worldToClient: (x: number, y: number) => {x: number; y: number} };
    }).__TRIX_CANVAS_DEBUG__;
    return api.worldToClient(x + 50, y + 60);
  }, saved);
  await page.mouse.click(position.x, position.y);
  await expect(page.locator('#nodePopup')).toHaveClass(/show/);
  await expect(page.locator('#popupPrompt')).toHaveValue(source.prompt);
});
