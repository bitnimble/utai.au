import React from 'react';
import type { PlaylistsPresenter } from './playlists_presenter';
import type { PlaylistsStore } from './playlists_store';

export const PlaylistsStoreContext = React.createContext<PlaylistsStore | null>(null);

export const PlaylistsPresenterContext = React.createContext<PlaylistsPresenter | null>(null);
