import { expect, type Page } from '@playwright/test';
import { HOST_PATH, test } from 'src/testing/e2e_test';

const track = (id: string, title: string, service = 'youtube_music'): Record<string, unknown> => ({
  id,
  service,
  title,
  artists: 'Band',
  durationSec: 200,
  sourceUrl: `https://music.test/${id}`,
  uploaderTitled: false,
});

const ready = (id: string, title: string): Record<string, unknown> => ({
  id: `e-${id}`,
  status: 'ready',
  track: track(id, title, 'spotify'),
  origin: track(id, title, 'spotify'),
});

const pending = (id: string, title: string, status: 'matching' | 'unmatched'): Record<string, unknown> => ({
  id: `e-${id}`,
  status,
  track: null,
  origin: track(id, title, 'spotify'),
});

const playlist = (revision: number, entries: Array<Record<string, unknown>>): Record<string, unknown> => ({
  id: 'p1',
  name: 'Road Trip',
  source: { service: 'spotify', id: 'x', url: 'https://open.spotify.com/playlist/x' },
  entries,
  revision,
});

type UtaiWindow = { utai?: { queue?: { items?: Array<{ title: string }> } } };

const hostQueueTitles = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as UtaiWindow).utai?.queue?.items?.map((i) => i.title) ?? []);

test('playlists: imports a playlist, finishes its matches, fixes one by hand, syncs, and queues it', async ({
  page,
}) => {
  let matched = false;
  let replaced: unknown;
  await page.route('**/api/music/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^.*\/music\//, '');
    const method = request.method();
    if (path === 'playlists' && method === 'GET') return route.fulfill({ json: { playlists: [] } });
    if (path === 'playlists/import') {
      expect(request.postDataJSON()).toEqual({ url: 'https://open.spotify.com/playlist/x' });
      return route.fulfill({
        json: playlist(1, [
          ready('a', 'Alpha'),
          pending('b', 'Bravo', 'matching'),
          pending('c', 'Charlie', 'unmatched'),
        ]),
      });
    }
    if (path === 'playlists/p1' && method === 'GET') {
      matched = true;
      return route.fulfill({
        json: playlist(2, [ready('a', 'Alpha'), ready('b', 'Bravo'), pending('c', 'Charlie', 'unmatched')]),
      });
    }
    if (path === 'search') return route.fulfill({ json: { results: [track('yt-c', 'Charlie (Live)')] } });
    if (path === 'playlists/p1/entries/e-c/track') {
      replaced = request.postDataJSON();
      return route.fulfill({
        json: playlist(3, [
          ready('a', 'Alpha'),
          ready('b', 'Bravo'),
          { id: 'e-c', status: 'ready', track: track('yt-c', 'Charlie (Live)'), origin: track('c', 'Charlie', 'spotify') },
        ]),
      });
    }
    if (path === 'playlists/p1/sync') {
      return route.fulfill({
        json: playlist(4, [
          ready('a', 'Alpha'),
          ready('d', 'Delta'),
          ready('b', 'Bravo'),
          { id: 'e-c', status: 'ready', track: track('yt-c', 'Charlie (Live)'), origin: track('c', 'Charlie', 'spotify') },
        ]),
      });
    }
    if (path === 'fetch') return route.fulfill({ status: 500, json: { detail: 'no audio here' } });
    return route.fulfill({ status: 404, json: { detail: `unexpected ${method} ${path}` } });
  });

  await page.goto(HOST_PATH);
  await page.getByTestId('queue-open').click();
  await page.getByTestId('queue-tab-playlists').click();
  await expect(page.getByTestId('playlists-empty')).toBeVisible();

  await page.getByTestId('playlist-import-input').fill('https://open.spotify.com/playlist/x');
  await page.getByTestId('playlist-import-submit').click();
  await expect(page.getByTestId('playlist-name')).toHaveValue('Road Trip');
  await expect(page.getByTestId('playlist-entry-title')).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  const statuses = page.getByTestId('playlist-entry-status');
  await expect(statuses.nth(2)).toContainText('No match found');

  await expect(statuses.nth(1)).toContainText('Spotify', { timeout: 5_000 });
  expect(matched).toBe(true);

  await page.getByTestId('playlist-entry-menu').nth(2).click();
  await page.getByTestId('playlist-entry-change').click();
  await expect(page.getByTestId('music-search-input')).toHaveValue('Band Charlie');
  await page.getByTestId('music-search-result-yt-c').click();
  await expect(statuses.nth(2)).toContainText('Plays Charlie (Live)');
  expect(replaced).toEqual({ track: { ...track('yt-c', 'Charlie (Live)'), album: null, coverUrl: null } });

  await page.getByTestId('playlist-sync').click();
  await expect(page.getByTestId('playlist-entry-title')).toHaveText(['Alpha', 'Delta', 'Bravo', 'Charlie']);

  await page.getByTestId('playlist-queue-all').click();
  await expect.poll(() => hostQueueTitles(page)).toEqual(['Alpha', 'Delta', 'Bravo', 'Charlie (Live)']);
});
