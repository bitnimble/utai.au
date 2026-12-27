import { expect, type Page, type WebSocketRoute } from '@playwright/test';
import { makeSongBundle } from 'src/testing/song_bundle';
import { E2E_HOST_TOKEN, E2E_SESSION_ID, HOST_PATH, test } from 'src/testing/e2e_test';

const REMOTE_PATH = `${HOST_PATH}/remote`;

class FakeRelay {
  private host: WebSocketRoute | undefined;
  private readonly remotes = new Map<string, WebSocketRoute>();
  private nextClient = 1;

  constructor(private state: unknown = null) {}

  async attach(page: Page): Promise<void> {
    await page.routeWebSocket(/\/api\/sessions\/[^/]+\/ws/, (ws) => this.connect(ws));
  }

  private connect(ws: WebSocketRoute): void {
    const params = new URL(ws.url()).searchParams;
    const role = params.get('role');
    if (role === 'host' && params.get('token') !== E2E_HOST_TOKEN) {
      void ws.close({ code: 4403 });
      return;
    }
    const clientId = `c${this.nextClient++}`;
    send(ws, { type: 'hello', clientId, hostConnected: this.host != null, state: this.state });
    if (role === 'host') {
      const previous = this.host;
      this.host = ws;
      if (previous != null) {
        send(previous, { type: 'replaced' });
        void previous.close({ code: 4000 });
      } else {
        this.broadcast({ type: 'host', connected: true });
      }
    } else {
      this.remotes.set(clientId, ws);
    }
    ws.onClose(() => {
      if (role !== 'host') {
        this.remotes.delete(clientId);
      } else if (this.host === ws) {
        this.host = undefined;
        this.broadcast({ type: 'host', connected: false });
      }
    });
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as Record<string, unknown>;
      if (role === 'host') {
        if (this.host !== ws) return;
        if (message.type === 'state') {
          this.state = message.state;
          this.broadcast({ type: 'state', state: message.state });
        } else if (message.type === 'reply') {
          const remote = this.remotes.get(String(message.to));
          if (remote) send(remote, { type: 'reply', reply: message.reply });
        }
      } else if (message.type === 'command' && this.host) {
        send(this.host, { type: 'command', from: clientId, command: message.command });
      }
    });
  }

  /** As if a remote had sent it, bypassing the remote page's UI. */
  sendToHost(command: Record<string, unknown>): void {
    if (this.host) send(this.host, { type: 'command', from: 'forged', command });
  }

  private broadcast(message: Record<string, unknown>): void {
    for (const remote of this.remotes.values()) send(remote, message);
  }
}

function send(ws: WebSocketRoute, message: Record<string, unknown>): void {
  ws.send(JSON.stringify(message));
}

type UtaiWindow = { utai?: { playbackEngine?: { state?: string }; queue?: { items?: unknown[] } } };

const hostPlayerState = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as UtaiWindow).utai?.playbackEngine?.state ?? '');

const hostQueueLength = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as UtaiWindow).utai?.queue?.items?.length ?? -1);

test('landing: creating a session opens its player, with a join QR for remotes', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('landing-create').click();
  await expect(page).toHaveURL(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);

  await page.getByTestId('session-join-open').click();
  const modal = page.getByTestId('session-join-modal');
  await expect(modal.getByTestId('session-join-qr')).toBeVisible();
  const joinUrl = new URL(REMOTE_PATH, page.url()).toString();
  await expect(modal.getByTestId('session-join-url')).toHaveText(joinUrl);

  await modal.getByTestId('session-remote-url').fill('https://karaoke.lan/');
  await expect(modal.getByTestId('session-join-url')).toHaveText(`https://karaoke.lan${REMOTE_PATH}`);
});

test('landing: joining checks the code, then opens the remote', async ({ page }) => {
  await page.route(/\/api\/sessions\/ZZZZ99$/, (route) => route.fulfill({ status: 404, json: { detail: 'No such session.' } }));
  await page.goto('/');
  await page.getByTestId('landing-code').fill('zzzz99');
  await page.getByTestId('landing-join').click();
  await expect(page.getByTestId('landing-error')).toBeVisible();

  await page.getByTestId('landing-code').fill(E2E_SESSION_ID.toLowerCase());
  await page.getByTestId('landing-join').click();
  await expect(page).toHaveURL(REMOTE_PATH);
  await expect(page.getByTestId('remote-page')).toBeVisible();
});

test('remote: searches through the host, queues, removes, drives playback, and sees it in history', async ({ page, context }) => {
  const relay = new FakeRelay();
  await relay.attach(page);
  await page.route('**/api/music/search?*', (route) =>
    route.fulfill({
      json: {
        results: [{ id: 't1', service: 'deezer', title: 'Remote Pick', artists: 'Phone', sourceUrl: 'u1' }],
      },
    }),
  );
  let releaseFetch = (): void => {};
  const fetchHeld = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  await page.route('**/api/music/fetch', async (route) => {
    await fetchHeld;
    await route.fulfill({ status: 500, json: { detail: 'no audio here' } });
  });
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);

  const remote = await context.newPage();
  await relay.attach(remote);
  await remote.goto(REMOTE_PATH);
  await expect(remote.getByTestId('remote-connection')).toHaveText('Connected');
  await expect(remote.getByTestId('remote-queue-empty')).toBeVisible();

  await remote.getByTestId('remote-tab-search').click();
  await remote.getByTestId('remote-search-input').fill('pick');
  await remote.getByTestId('remote-search-submit').click();
  await remote.getByTestId('music-search-result-t1').getByTestId('remote-search-add').click();

  await remote.getByTestId('remote-tab-queue').click();
  await expect(remote.getByTestId('remote-queue-item-title')).toHaveText(['Remote Pick']);
  await expect.poll(() => hostQueueLength(page)).toBe(1);
  await remote.getByTestId('remote-remove').click();
  await expect(remote.getByTestId('remote-queue-empty')).toBeVisible();
  await expect.poll(() => hostQueueLength(page)).toBe(0);
  releaseFetch();

  await page.locator('input[type="file"][accept=".zip,application/zip"]').setInputFiles({
    name: 'Imported.utai.zip',
    mimeType: 'application/zip',
    buffer: makeSongBundle(30),
  });
  await expect(remote.getByTestId('remote-song-title')).toHaveText('Imported', { timeout: 15_000 });
  await expect.poll(() => hostPlayerState(page), { timeout: 15_000 }).toBe('playing');

  await remote.getByTestId('remote-play').click();
  await expect.poll(() => hostPlayerState(page)).toBe('paused');
  await expect(remote.getByTestId('remote-play')).toHaveAttribute('aria-label', 'Play');
  await remote.getByTestId('remote-play').click();
  await expect.poll(() => hostPlayerState(page)).toBe('playing');

  await remote.getByTestId('remote-tab-history').click();
  await expect(remote.getByTestId('remote-history-item-title')).toHaveText(['Imported']);
  await page.getByTestId('queue-open').click();
  await page.getByTestId('queue-tab-history').click();
  await expect(page.getByTestId('queue-history-item-title')).toHaveText(['Imported']);
  await expect(remote.getByTestId('remote-history-add')).toHaveCount(0);
  await page.getByTestId('queue-history-add').click();
  await expect.poll(() => hostQueueLength(page)).toBe(1);
});

const song = (id: string, title: string): Record<string, unknown> => ({
  id,
  service: 'deezer',
  title,
  artists: 'Band',
  sourceUrl: `u-${id}`,
  uploaderTitled: false,
});

test('remote: edits the host playlists through the host, and queues from them', async ({ page, context }) => {
  const relay = new FakeRelay();
  await relay.attach(page);
  const roadTrip = {
    id: 'p1',
    name: 'Road Trip',
    source: null,
    revision: 1,
    entries: [
      { id: 'e1', status: 'ready', track: song('t1', 'Alpha'), origin: null },
      { id: 'e2', status: 'unmatched', track: null, origin: song('t2', 'Bravo') },
      { id: 'e3', status: 'ready', track: song('t3', 'Charlie'), origin: null },
    ],
  };
  const calls: string[] = [];
  await page.route('**/api/music/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^.*\/music\//, '');
    const body = request.postDataJSON() as Record<string, unknown> | null;
    calls.push(`${request.method()} ${path}`);
    if (path === 'playlists') {
      return route.fulfill({
        json: { playlists: [{ ...roadTrip, entries: undefined, songCount: roadTrip.entries.length }] },
      });
    }
    if (request.method() !== 'GET') roadTrip.revision++;
    if (path === 'playlists/p1' && request.method() === 'PATCH') roadTrip.name = String(body?.name);
    if (path === 'playlists/p1/entries/e2/track') {
      roadTrip.entries[1] = { id: 'e2', status: 'ready', track: body?.track as never, origin: song('t2', 'Bravo') };
    }
    if (path === 'playlists/p1/entries/e1') roadTrip.entries = roadTrip.entries.filter((e) => e.id !== 'e1');
    if (path.startsWith('playlists/p1')) return route.fulfill({ json: roadTrip });
    if (path === 'search') return route.fulfill({ json: { results: [song('found', 'Bravo (Live)')] } });
    return route.fulfill({ status: 500, json: { detail: 'no audio here' } });
  });
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);
  await page.getByTestId('queue-open').click();
  await page.getByTestId('queue-tab-playlists').click();
  await page.getByTestId('playlist-row').click();
  await expect(page.getByTestId('playlist-name')).toHaveValue('Road Trip');

  const remote = await context.newPage();
  await relay.attach(remote);
  await remote.goto(REMOTE_PATH);
  await expect(remote.getByTestId('remote-connection')).toHaveText('Connected');
  await remote.getByTestId('remote-tab-playlists').click();
  await expect(remote.getByTestId('playlist-row')).toHaveText(['Road Trip3 songs']);
  await remote.getByTestId('playlist-row').click();

  await remote.getByTestId('playlist-name').fill('Night Drive');
  await remote.getByTestId('playlist-name').press('Enter');
  await expect(page.getByTestId('playlist-name')).toHaveValue('Night Drive');

  await remote.getByTestId('playlist-entry-menu').nth(1).click();
  await remote.getByTestId('playlist-entry-change').click();
  await remote.getByTestId('music-search-result-found').click();
  await expect(remote.getByTestId('playlist-entry-status').nth(1)).toContainText('Plays Bravo (Live)');
  await expect(page.getByTestId('playlist-entry-status').nth(1)).toContainText('Plays Bravo (Live)');

  await remote.getByTestId('playlist-entry-menu').first().click();
  await remote.getByTestId('playlist-entry-remove').click();
  await expect(remote.getByTestId('playlist-entry-title')).toHaveText(['Bravo', 'Charlie']);

  relay.sendToHost({
    kind: 'playlistRequest',
    requestId: 99,
    request: { kind: 'addTrack', id: 'p1', track: song('x', 'Never offered') },
  });
  relay.sendToHost({
    kind: 'playlistRequest',
    requestId: 100,
    request: { kind: 'replaceTrack', id: 'p1', entryId: 'e3', track: song('x', 'Never offered') },
  });

  await remote.getByTestId('playlist-entry-queue').last().click();
  await expect.poll(() => hostQueueLength(page)).toBe(1);
  await remote.getByTestId('playlist-queue-all').click();
  await expect.poll(() => hostQueueLength(page)).toBe(3);
  await remote.getByTestId('remote-tab-queue').click();
  await expect(remote.getByTestId('remote-queue-item-title')).toHaveText(['Charlie', 'Bravo (Live)', 'Charlie']);
  expect(calls).not.toContain('POST playlists/p1/entries');
  expect(calls).not.toContain('PUT playlists/p1/entries/e3/track');
});

test('remote: queues as much of a long playlist as fits, and says so', async ({ page, context }) => {
  const relay = new FakeRelay();
  await relay.attach(page);
  const entries = Array.from({ length: 120 }, (_, i) => ({
    id: `e${i}`,
    status: 'ready',
    track: song(`t${i}`, `Song ${i}`),
    origin: null,
  }));
  const long = { id: 'p1', name: 'Long One', source: null, revision: 1 };
  await page.route('**/api/music/playlists**', (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith('/playlists')
        ? { playlists: [{ ...long, songCount: entries.length }] }
        : { ...long, entries },
    }),
  );
  let releaseFetch = (): void => {};
  const fetchHeld = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  await page.route('**/api/music/fetch', async (route) => {
    await fetchHeld;
    await route.fulfill({ status: 500, json: { detail: 'no audio here' } });
  });
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);

  const remote = await context.newPage();
  await relay.attach(remote);
  await remote.goto(REMOTE_PATH);
  await expect(remote.getByTestId('remote-connection')).toHaveText('Connected');
  await remote.getByTestId('remote-tab-playlists').click();
  await remote.getByTestId('playlist-row').click();
  await remote.getByTestId('playlist-queue-all').click();
  await expect(remote.getByTestId('remote-added')).toContainText('Added 100 of 120 songs to the queue.');
  expect(await hostQueueLength(page)).toBe(100);

  await remote.getByTestId('playlist-queue-all').click();
  await expect(remote.getByText('The queue is full.')).toBeVisible();
  expect(await hostQueueLength(page)).toBe(100);
  releaseFetch();
});

type TrackMix = { id: string; role: string; volume: number; muted: boolean; effects: string[] };
type MixWindow = {
  utai?: {
    playbackEngine?: { speed?: number; audioTracks?: Map<string, TrackMix> };
    presenter?: { setTrackVolume: (id: string, volume: number) => void; setSpeed: (speed: number) => void };
    audioDevice?: { outputVolume: number };
    audioDevicePresenter?: { setOutputVolume: (volume: number) => void };
  };
};

const hostTrack = (page: Page, role: string): Promise<TrackMix | null> =>
  page.evaluate((role) => {
    const tracks = (window as unknown as MixWindow).utai?.playbackEngine?.audioTracks?.values() ?? [];
    const track = [...tracks].find((t) => t.role === role);
    return track
      ? { id: track.id, role: track.role, volume: track.volume, muted: track.muted, effects: [...track.effects] }
      : null;
  }, role);

const hostSpeed = (page: Page): Promise<number | undefined> =>
  page.evaluate(() => (window as unknown as MixWindow).utai?.playbackEngine?.speed);

const hostOutputVolume = (page: Page): Promise<number | undefined> =>
  page.evaluate(() => (window as unknown as MixWindow).utai?.audioDevice?.outputVolume);

test('remote: mixes each track, sets the speed, and toggles the vocal effect', async ({ page, context }) => {
  const relay = new FakeRelay();
  await relay.attach(page);
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);

  const remote = await context.newPage();
  await relay.attach(remote);
  await remote.goto(REMOTE_PATH);
  await expect(remote.getByTestId('remote-connection')).toHaveText('Connected');
  await remote.getByTestId('remote-tab-audio').click();
  await expect(remote.getByTestId('remote-speed')).toBeDisabled();

  await page.locator('input[type="file"][accept=".zip,application/zip"]').setInputFiles({
    name: 'Imported.utai.zip',
    mimeType: 'application/zip',
    buffer: makeSongBundle(30, { vocals: true }),
  });
  await expect(remote.getByTestId('remote-speed')).toBeEnabled({ timeout: 15_000 });
  await expect.poll(() => hostTrack(page, 'vocals')).not.toBeNull();
  await expect.poll(() => hostTrack(page, 'backing')).not.toBeNull();
  const vocals = await hostTrack(page, 'vocals');
  const backing = await hostTrack(page, 'backing');
  if (vocals == null || backing == null) throw new Error('the host is missing a stem');

  const vocalMute = remote.getByRole('button', { name: /mute vocals/i });
  await expect(vocalMute).toHaveAttribute('aria-pressed', String(vocals.muted));
  await vocalMute.click();
  await expect.poll(async () => (await hostTrack(page, 'vocals'))?.muted).toBe(!vocals.muted);
  await expect(vocalMute).toHaveAttribute('aria-pressed', String(!vocals.muted));

  const vocalVolume = remote.getByTestId(`remote-track-volume-${vocals.id}`);
  await vocalVolume.fill('40');
  await vocalVolume.blur();
  await expect.poll(async () => (await hostTrack(page, 'vocals'))?.volume).toBe(0.4);
  await expect(vocalVolume).toHaveValue('40');

  const backingVolume = remote.getByTestId(`remote-track-volume-${backing.id}`);
  await backingVolume.fill('10');
  await backingVolume.fill('70');
  await backingVolume.blur();
  await expect.poll(async () => (await hostTrack(page, 'backing'))?.volume).toBe(0.7);
  await expect(backingVolume).toHaveValue('70');
  await remote.getByRole('button', { name: 'Mute Instrumental' }).click();
  await expect.poll(async () => (await hostTrack(page, 'backing'))?.muted).toBe(true);
  await expect(remote.getByRole('button', { name: 'Unmute Instrumental' })).toHaveAttribute('aria-pressed', 'true');
  expect((await hostTrack(page, 'vocals'))?.volume).toBe(0.4);

  await remote.getByTestId('remote-speed').fill('0.75');
  await remote.getByTestId('remote-speed').blur();
  await expect.poll(() => hostSpeed(page)).toBe(0.75);
  await expect(remote.getByTestId('remote-speed')).toHaveValue('0.75');

  await remote.getByTestId('remote-volume').fill('50');
  await remote.getByTestId('remote-volume').blur();
  await expect.poll(() => hostOutputVolume(page)).toBe(0.5);

  await page.evaluate((id) => {
    const utai = (window as unknown as MixWindow).utai;
    utai?.presenter?.setTrackVolume(id, 0.2);
    utai?.presenter?.setSpeed(1.25);
    utai?.audioDevicePresenter?.setOutputVolume(0.3);
  }, vocals.id);
  await expect(vocalVolume).toHaveValue('20');
  await expect(remote.getByTestId('remote-speed')).toHaveValue('1.25');
  await expect(remote.getByTestId('remote-volume')).toHaveValue('30');

  await remote.getByTestId('remote-surround-reverb').click();
  await expect.poll(async () => (await hostTrack(page, 'vocals'))?.effects).toEqual(['surround-reverb']);
  await expect(remote.getByTestId('remote-surround-reverb')).toBeChecked();
  await remote.getByTestId('remote-surround-reverb').click();
  await expect.poll(async () => (await hostTrack(page, 'vocals'))?.effects).toEqual([]);
});

test('host: another device can take over hosting, and this one can take it back',async ({ page, context }) => {
  const relay = new FakeRelay();
  await relay.attach(page);
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-join-open')).toBeVisible();

  const other = await context.newPage();
  await relay.attach(other);
  await other.route(/\/api\/sessions\/[A-Z0-9]+$/, (route) =>
    route.fulfill({ json: { id: E2E_SESSION_ID, publicUrl: null } }),
  );
  await other.goto(HOST_PATH);
  await expect(other.getByTestId('session-join-open')).toBeVisible();
  await expect(page.getByTestId('session-reclaim')).toBeVisible();

  await page.getByTestId('session-reclaim').click();
  await expect(page.getByTestId('session-join-open')).toBeVisible();
  await expect(other.getByTestId('session-reclaim')).toBeVisible();
});

test('host: a session the relay lost is swapped for a new one', async ({ page }) => {
  let restarted = false;
  let live: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/api\/sessions\/[^/]+\/ws/, (ws) => {
    if (restarted && ws.url().includes(E2E_SESSION_ID)) {
      void ws.close({ code: 4404 });
      return;
    }
    live = ws;
    send(ws, { type: 'hello', clientId: 'c1', hostConnected: false, state: null });
  });
  await page.route(/\/api\/sessions$/, (route) =>
    route.fulfill({ json: { id: 'NEW111', publicUrl: null, hostToken: 'new-token' } }),
  );
  await page.goto(HOST_PATH);
  await expect(page.getByTestId('session-code')).toHaveText(E2E_SESSION_ID);

  restarted = true;
  await live?.close({ code: 1012 });
  await expect(page.getByTestId('session-code')).toHaveText('NEW111');
  await expect(page).toHaveURL('/session/NEW111');
});

test('host: a reloaded host picks its song history back up, and a remote can re-add from it', async ({
  page,
  context,
}) => {
  const relay = new FakeRelay({
    nowPlaying: null,
    playback: 'idle',
    positionSec: 0,
    outputVolume: 1,
    queue: [],
    history: [
      {
        title: 'Second',
        artist: 'B',
        track: { id: 't2', service: 'deezer', title: 'Second', artists: 'B', sourceUrl: 'u2', uploaderTitled: false },
      },
      { title: 'First', artist: 'A' },
    ],
    canSkip: false,
  });
  await relay.attach(page);
  await page.route('**/api/music/fetch', (route) => route.fulfill({ status: 500, json: { detail: 'no audio here' } }));
  await page.goto(HOST_PATH);
  await page.getByTestId('queue-open').click();
  await page.getByTestId('queue-tab-history').click();
  await expect(page.getByTestId('queue-history-item-title')).toHaveText(['Second', 'First']);
  await expect(page.getByTestId('queue-history-add')).toHaveCount(1);

  relay.sendToHost({
    kind: 'add',
    track: { id: 'x', service: 'deezer', title: 'Never offered', artists: 'X', sourceUrl: 'ux', uploaderTitled: false },
  });

  const remote = await context.newPage();
  await relay.attach(remote);
  await remote.goto(REMOTE_PATH);
  await remote.getByTestId('remote-tab-history').click();
  await expect(remote.getByTestId('remote-history-item-title')).toHaveText(['Second', 'First']);
  await expect(remote.getByTestId('remote-history-add')).toHaveCount(1);
  await remote.getByTestId('remote-history-add').click();
  await expect.poll(() => hostQueueLength(page)).toBe(1);
});

test('host: a session this browser did not create offers to join it as a remote', async ({ page }) => {
  await page.route(/\/api\/sessions\/XYZ123$/, (route) => route.fulfill({ json: { id: 'XYZ123', publicUrl: null } }));
  await page.goto('/session/XYZ123');
  await page.getByTestId('host-elsewhere').getByRole('link', { name: 'Join it as a remote' }).click();
  await expect(page).toHaveURL('/session/XYZ123/remote');
});

test('remote: shares a join QR for other phones', async ({ page }) => {
  await new FakeRelay().attach(page);
  await page.goto(REMOTE_PATH);
  await page.getByTestId('remote-share-open').click();
  const modal = page.getByTestId('remote-share-modal');
  await expect(modal.getByTestId('session-join-qr')).toBeVisible();
  await expect(modal.getByTestId('session-join-url')).toHaveText(page.url());
});

test('remote: an unknown session says so', async ({ page }) => {
  await page.routeWebSocket(/\/api\/sessions\/[^/]+\/ws/, (ws) => ws.close({ code: 4404 }));
  await page.goto(REMOTE_PATH);
  await expect(page.getByTestId('remote-missing')).toBeVisible();
});
