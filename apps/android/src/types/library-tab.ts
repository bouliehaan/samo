import { type AndroidFullCollectionState } from '../services/full-collection';
import { type LibraryMediaType } from './library-display';

export type LibrarySort = 'name' | 'recents';

/** The media types that own a whole navbar tab, and therefore a browse grid
 *  that must list the COMPLETE collection — not the Home shelf slice. */
export type MediaTypeCollectionKey = Extract<LibraryMediaType, 'audiobooks' | 'podcasts'>;

export const MEDIA_TYPE_COLLECTION_KEYS: MediaTypeCollectionKey[] = ['audiobooks', 'podcasts'];

/** Full mirror collections behind the Audiobooks / Podcasts tab grids. */
export type MediaTypeCollectionsState = Record<MediaTypeCollectionKey, AndroidFullCollectionState>;

export const EMPTY_MEDIA_TYPE_COLLECTIONS: MediaTypeCollectionsState = {
    audiobooks: { status: 'idle' },
    podcasts: { status: 'idle' },
};

export const LIBRARY_SORTS: Array<{ id: LibrarySort; label: string }> = [
    { id: 'recents', label: 'Recents' },
    { id: 'name', label: 'Name' },
];
