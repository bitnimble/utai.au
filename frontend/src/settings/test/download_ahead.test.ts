import { expect, test } from 'bun:test';
import { AppSettingsPresenter } from 'src/settings/app_settings_presenter';
import { AppSettingsStore } from 'src/settings/app_settings_store';

test('download-ahead starts at 5, stays within 1..50, and survives a reload', () => {
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    },
  });

  const store = new AppSettingsStore();
  const presenter = new AppSettingsPresenter(store);
  expect(store.downloadAhead).toBe(5);

  presenter.setDownloadAhead(0);
  expect(store.downloadAhead).toBe(1);
  presenter.setDownloadAhead(999);
  expect(store.downloadAhead).toBe(50);
  presenter.setDownloadAhead(Number.NaN);
  expect(store.downloadAhead).toBe(50);
  presenter.setDownloadAhead(3);

  const reloaded = new AppSettingsStore();
  new AppSettingsPresenter(reloaded);
  expect(reloaded.downloadAhead).toBe(3);
});
