type PlaylistContextItem = {
  videoId: string;
  index: number;
  available: boolean;
};

type PlaylistContextSource<T extends PlaylistContextItem> = {
  playlistId: string;
  items: T[];
  itemCountText?: string;
};

function buildPlaylistWatchUrl(
  playlistId: string,
  item: Pick<PlaylistContextItem, 'videoId' | 'index'> | null,
) {
  if (!item?.videoId) return '';
  const params = new URLSearchParams({
    v: item.videoId,
    list: playlistId,
    index: String(Math.max(1, Math.floor(Number(item.index) || 1))),
  });
  return `/watch?${params.toString()}`;
}

/**
 * Treat the video ID as authoritative and the URL index as a position hint.
 * Playlist edits can leave old YouTube links with a stale index, while the
 * video ID still identifies the intended item.
 */
function buildPlaylistContext<T extends PlaylistContextItem>(
  fetchedPlaylist: PlaylistContextSource<T> | null,
  videoId: string,
  requestedPlaylistIndex: number,
) {
  if (!fetchedPlaylist || fetchedPlaylist.items.length === 0) return null;
  const foundArrayIndex = fetchedPlaylist.items.findIndex(item => item.videoId === videoId);
  const currentIndex = foundArrayIndex >= 0
    ? fetchedPlaylist.items[foundArrayIndex].index
    : Math.max(1, Math.floor(Number(requestedPlaylistIndex) || 1));
  const prev = foundArrayIndex > 0
    ? fetchedPlaylist.items.slice(0, foundArrayIndex).reverse()
      .find(item => item.available && item.videoId) || null
    : null;
  const next = foundArrayIndex >= 0
    ? fetchedPlaylist.items.slice(foundArrayIndex + 1)
      .find(item => item.available && item.videoId) || null
    : null;
  const items = fetchedPlaylist.items.map(item => ({
    ...item,
    watchUrl: item.available
      ? buildPlaylistWatchUrl(fetchedPlaylist.playlistId, item)
      : '',
  }));
  const declaredTotal = Number.parseInt(
    String(fetchedPlaylist.itemCountText || '').replace(/[^0-9]/g, ''),
    10,
  );
  const totalItems = Math.max(
    items.length,
    currentIndex,
    Number.isFinite(declaredTotal) ? declaredTotal : 0,
  );
  return {
    ...fetchedPlaylist,
    items,
    currentIndex,
    totalItems,
    prevUrl: buildPlaylistWatchUrl(fetchedPlaylist.playlistId, prev),
    nextUrl: buildPlaylistWatchUrl(fetchedPlaylist.playlistId, next),
  };
}

export { buildPlaylistContext, buildPlaylistWatchUrl };
