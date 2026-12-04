import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { aemResponse, createAemFixture } from './fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({ root, server: { host: '127.0.0.1', port: 0 } });
await server.listen();
const browser = await chromium.launch({
  channel: process.env.VOXEL_BROWSER_CHANNEL ?? 'chrome',
  args: process.platform === 'darwin' ? ['--use-angle=metal'] : [],
});

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  let reads = 0;
  const chunkPaths = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) {
      errors.push(message.text());
    }
  });
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.fulfill({ json: { version: 8, sources: {}, layers: [] } }),
  );
  await page.route('**/aem.zarr/**', async (route) => {
    const path = new URL(route.request().url()).pathname.split('/aem.zarr')[1];
    if (path.includes('/c/')) {
      reads++;
      chunkPaths.push(path);
      // Keep fine requests pending long enough to exercise loading states.
      await new Promise((resolve) => setTimeout(resolve, path.includes('/0/c/') ? 250 : 20));
    }
    await route.fulfill(aemResponse(path));
  });
  const idle = () =>
    page.waitForFunction(() => {
      const source = window.aem?.viewer;
      if (!source) {
        return false;
      }
      const stats = source.getStats();
      return !stats.loadingFields;
    });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => {
    const source = window.aem?.viewer;
    return source?.getDisplayedCells().some((tile) => tile.mesh.count > 0);
  });

  await idle();
  assert.equal(await page.locator('[role=alert]').count(), 0);
  assert.equal(await page.locator('#status').textContent(), '');
  assert.ok(
    !chunkPaths.some((path) => path.includes('distant/') && !path.includes('/z/c/')),
    'An offscreen field must not load scalar or coverage chunks',
  );
  assert.deepEqual(await page.locator('#survey option').allTextContents(), [
    'All available surveys',
    'Survey area 1',
    'Survey area 2',
  ]);
  assert.equal(await page.locator('a[target="_blank"]').count(), 1);
  const cameraAlignment = await page.evaluate(async () => {
    const viewer = window.aem.viewer;
    const original = viewer.getView();
    const samples = [];

    for (const zoom of [5, 3, 1]) {
      viewer.setView({ ...original, zoom, bearing: 150 });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const viewport = viewer.deck.getViewports()[0];
      const position = [original.longitude, original.latitude];
      const deck = viewport.project([...position, 0]);
      const map = viewer.map.project(position);
      samples.push({
        zoom,
        mapZoom: viewer.map.getZoom(),
        errorPixels: Math.hypot(deck[0] - map.x, deck[1] - map.y),
      });
    }

    viewer.setView(original);
    return samples;
  });
  assert.ok(
    cameraAlignment.every(
      (sample) => Math.abs(sample.zoom - sample.mapZoom) < 1e-8 && sample.errorPixels < 0.01,
    ),
    'The basemap must stay aligned with Deck at low zoom and rotated bearings',
  );
  await page.waitForTimeout(200);
  await idle();
  const loaded = reads;

  await page.getByRole('checkbox', { name: '20–30', exact: true }).uncheck();
  await page.waitForTimeout(150);
  assert.equal(reads, loaded, 'Filtering categories must reuse loaded meshes');
  await page.getByRole('checkbox', { name: '20–30', exact: true }).check();
  await page.getByRole('button', { name: 'Chunk inspector', exact: true }).click();
  await page.locator('#debug-counters').waitFor();
  const selectedBounds = await page.evaluate(() => {
    const state = window.aem.viewer.getReader().getDebugState();
    const chunks = state.chunks.filter((chunk) => chunk.selected);
    return [0, 1, 2].map((axis) => [
      Math.min(...chunks.map((chunk) => chunk.min[axis])),
      Math.max(...chunks.map((chunk) => chunk.max[axis])),
    ]);
  });
  assert.ok(
    selectedBounds.every(([min, max]) => Math.abs(min) < 1e-8 && Math.abs(max - 1) < 1e-8),
    'The inspector must fit the selected chunks',
  );
  assert.equal(
    await page.getByRole('button', { name: '3D camera view' }).getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(reads, loaded, 'Opening the inspector must not fetch data');
  await page.getByRole('button', { name: 'Close chunk inspector' }).click();
  await page.waitForFunction(() => document.activeElement?.id === 'show-inspector');

  const hoverPoint = await page.evaluate(() => {
    const viewer = window.aem.viewer;
    const viewport = viewer.deck.getViewports()[0];

    for (let y = 80; y < viewport.height - 40; y += 20) {
      for (let x = 420; x < viewport.width - 40; x += 20) {
        if (viewer.pick(x, y)) {
          return { x, y };
        }
      }
    }
  });
  assert.ok(hoverPoint, 'A displayed AEM cell must be pickable');
  await page.mouse.move(hoverPoint.x, hoverPoint.y);
  await page.getByRole('tooltip').waitFor();
  assert.match(await page.getByRole('tooltip').textContent(), /coarse fraction/);

  await page.getByLabel('Surveys', { exact: true }).selectOption('survey-area-2');
  await idle();
  assert.ok(
    await page.evaluate(() =>
      window.aem.viewer
        .getDisplayedCells()
        .every((tile) => tile.field.attributes.survey_area_id === 'survey-area-2'),
    ),
  );
  await page.getByRole('button', { name: 'Hide cells', exact: true }).click();
  await page.waitForFunction(() => window.aem.viewer.getStats().loadingFields === 0);
  const hiddenReads = reads;
  await page.evaluate(() => {
    const viewer = window.aem.viewer;
    viewer.setView({
      ...viewer.getView(),
      longitude: -121.5,
      latitude: 36.55,
      position: [0, 0, -3000],
      pitch: 110,
    });
  });
  await page.waitForTimeout(200);
  assert.equal(reads, hiddenReads, 'Hidden cells must not fetch during underground navigation');
  await page.getByRole('button', { name: 'Show cells', exact: true }).click();
  await page.getByRole('button', { name: 'Reset view', exact: true }).click();
  await idle();
  await page.getByRole('checkbox', { name: 'Map backdrop', exact: true }).uncheck();
  assert.equal(await page.locator('#map').evaluate((el) => getComputedStyle(el).opacity), '0');
  await page.getByRole('checkbox', { name: 'Map backdrop', exact: true }).check();
  await page.getByRole('button', { name: 'Chunk inspector', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 700 });
  await page.waitForTimeout(100);
  assert.equal(await page.getByRole('complementary', { name: 'AEM controls' }).isVisible(), false);
  const inspector = await page.locator('#chunk-inspector').boundingBox();
  assert.ok(inspector.x >= 0 && inspector.y + inspector.height <= 700);
  await page.getByRole('button', { name: 'Close chunk inspector' }).click();
  assert.equal(await page.getByRole('complementary', { name: 'AEM controls' }).isVisible(), true);
  assert.deepEqual(errors, []);
  await page.close();
  const streaming = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const spatialFixture = createAemFixture({ size: 256, spatialChunkSize: 128 });
  let releaseRegion;
  let heldRegion = false;
  let missingRegionReads = 0;
  const delayedRegion = new Promise((resolve) => {
    releaseRegion = resolve;
  });
  await streaming.route('https://tiles.openfreemap.org/**', (route) =>
    route.fulfill({ json: { version: 8, sources: {}, layers: [] } }),
  );
  await streaming.route('**/aem.zarr/**', async (route) => {
    const path = new URL(route.request().url()).pathname.split('/aem.zarr')[1];
    if (path === '/coarse_fraction/survey-area-1/validity/c/0/0/0') {
      missingRegionReads++;
      await route.fulfill({ status: 404 });
      return;
    }
    if (path === '/coarse_fraction/survey-area-1/validity/c/0/1/1') {
      heldRegion = true;
      await delayedRegion;
    }
    await route.fulfill(spatialFixture(path));
  });
  try {
    await streaming.goto(server.resolvedUrls.local[0]);
    await streaming.waitForFunction(
      () =>
        window.aem?.viewer
          .getDisplayedCells()
          .some((cell) => cell.field.path === '/coarse_fraction/survey-area-1'),
      null,
      { timeout: 20000 },
    );
    for (let attempt = 0; attempt < 100 && !heldRegion; attempt++) {
      await streaming.waitForTimeout(20);
    }
    assert.equal(heldRegion, true, 'The delayed native region must actually be requested');
    assert.ok(
      await streaming.evaluate(() => window.aem.viewer.getStats().loadingFields > 0),
      'Other regions must display while this field still has a blocked region',
    );
    assert.equal(await streaming.locator('[role=alert]').count(), 0);
    releaseRegion();
    await streaming.waitForFunction(() => window.aem.viewer.getStats().loadingFields === 0);
    assert.equal(missingRegionReads, 1, 'The initial view must request the missing region');
    const empty = await streaming.evaluate(async () => {
      const { reader } = window.aem.fields.find(
        (field) => field.path === '/coarse_fraction/survey-area-1',
      );

      reader.cache.clear();
      const grid = await reader.read(0, {
        levelIndex: 0,
        region: { start: [0, 0, 0], end: [128, 128, 32] },
      });

      return grid.values.every(Number.isNaN);
    });
    assert.equal(empty, true, 'Absent validity chunks must stay empty');
    assert.equal(
      missingRegionReads,
      1,
      'A known missing key must not refetch when decoded chunks are evicted',
    );
    await streaming.evaluate(() => {
      window.previousAemView = window.aem.viewer.getView();
      window.previousAemMeshes = new Set(
        window.aem.viewer.getDisplayedCells().map((cell) => cell.mesh),
      );
      window.aem.viewer.setView({ ...window.previousAemView, longitude: -118 });
    });
    await streaming.waitForTimeout(200);
    await streaming.waitForFunction(() => window.aem.viewer.getStats().loadingFields === 0);
    await streaming.evaluate(() => window.aem.viewer.setView(window.previousAemView));
    await streaming.waitForTimeout(200);
    await streaming.waitForFunction(() => window.aem.viewer.getStats().loadingFields === 0);
    assert.ok(
      await streaming.evaluate(() => {
        const cells = window.aem.viewer.getDisplayedCells();
        return cells.length > 0 && cells.every((cell) => window.previousAemMeshes.has(cell.mesh));
      }),
      'Panning away and back must reuse prepared meshes rather than blanking and rebuilding them',
    );
  } finally {
    releaseRegion();
    await streaming.close();
  }
  console.log(
    'AEM streaming, categories, picking, surveys, navigation, inspector and pause/resume passed',
  );
} finally {
  await browser.close();
  await server.close();
}
