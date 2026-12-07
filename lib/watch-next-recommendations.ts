type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value)
  ? value as ObjectValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';

export interface RelatedVideo {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
  publishedText: string;
  liveStatus: 'not_live' | 'is_live' | 'is_upcoming';
}

function text(value: unknown): string {
  const data = object(value);
  return string(data.content) || string(data.simpleText)
    || array(data.runs).map(run => string(object(run).text)).join('');
}

function channelId(root: unknown): string {
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    if (++visited > 10_000) throw new Error('Recommendation channel metadata exceeds traversal limit');
    const value = stack.pop();
    const entry = object(value);
    const browseId = string(object(entry.browseEndpoint).browseId);
    if (browseId.startsWith('UC')) return browseId;
    const children = Array.isArray(value) ? value : Object.values(entry);
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i] && typeof children[i] === 'object') stack.push(children[i]);
    }
  }
  return '';
}

function legacyVideo(renderer: ObjectValue): RelatedVideo | null {
  const videoId = string(renderer.videoId);
  const byline = object(renderer.longBylineText);
  const id = string(object(object(object(array(byline.runs)[0]).navigationEndpoint).browseEndpoint).browseId);
  if (!videoId || !id) return null;
  const timeStatus = array(renderer.thumbnailOverlays)
    .map(overlay => object(object(overlay).thumbnailOverlayTimeStatusRenderer))
    .find(overlay => Object.keys(overlay).length) || {};
  const labels = [text(timeStatus.text), ...array(renderer.badges).map(badge => {
    const metadata = object(object(badge).metadataBadgeRenderer);
    return string(metadata.label) || string(metadata.tooltip);
  })].join(' ').toUpperCase();
  const style = string(timeStatus.style).toUpperCase();
  const upcoming = Boolean(object(renderer.upcomingEventData).startTime) || style.includes('UPCOMING') || labels.includes('UPCOMING');
  return {
    videoId, title: text(renderer.title), channelTitle: text(byline), channelId: id,
    publishedText: text(renderer.publishedTimeText),
    liveStatus: upcoming ? 'is_upcoming' : style.includes('LIVE') || labels.includes('LIVE NOW') ? 'is_live' : 'not_live',
  };
}

function modernVideo(renderer: ObjectValue): RelatedVideo | null {
  if (renderer.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;
  const videoId = string(renderer.contentId);
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const metadata = object(object(renderer.metadata).lockupMetadataViewModel);
  const rows = array(object(object(metadata.metadata).contentMetadataViewModel).metadataRows);
  // Search avatar/channel metadata, never menu actions or recommended-video titles.
  // Collaboration cards have an avatar stack with multiple channel endpoints;
  // the app's single-channel projection uses the first in source order. The raw
  // items returned by the decoder retain the complete collaboration structure.
  const id = channelId(metadata.image) || channelId(metadata.metadata);
  if (!id) return null;
  const byline = array(object(rows[0]).metadataParts).map(part => text(object(part).text)).join(' · ');
  const detailTexts = rows.slice(1).flatMap(row => array(object(row).metadataParts).map(part => text(object(part).text)));
  const overlays = array(object(object(renderer.contentImage).thumbnailViewModel).overlays);
  const badges = overlays.flatMap(overlay => array(object(object(overlay).thumbnailBottomOverlayViewModel).badges)
    .map(badge => object(object(badge).thumbnailBadgeViewModel)));
  const upcoming = Boolean(object(renderer.upcomingEventData).startTime)
    || badges.some(badge => /UPCOMING/.test(string(badge.badgeStyle)) || /^(UPCOMING|PREMIERE)$/i.test(string(badge.text)))
    || detailTexts.some(value => /^scheduled for\b/i.test(value));
  const live = badges.some(badge => /(?:^|_)LIVE(?:_|$)/.test(string(badge.badgeStyle)) || /^LIVE(?: NOW)?$/i.test(string(badge.text)));
  return {
    videoId, title: text(metadata.title), channelTitle: byline, channelId: id,
    publishedText: detailTexts.find(value => /\b(?:ago|streamed|premiered|scheduled|today|yesterday)\b/i.test(value)) || '',
    liveStatus: upcoming ? 'is_upcoming' : live ? 'is_live' : 'not_live',
  };
}

/** Decode observed layouts, not ranking logic. Does not fetch, sort or deduplicate. */
export function decodeWatchNextRecommendations(results: unknown) {
  const items = array(results);
  const videos: RelatedVideo[] = [];
  const continuationTokens: string[] = [];
  const stack = [...items].reverse();
  let visited = 0;
  while (stack.length) {
    if (++visited > 5_000) throw new Error('Recommendation items exceed traversal limit');
    const entry = object(stack.pop());
    const legacy = object(entry.compactVideoRenderer);
    const modern = object(entry.lockupViewModel);
    const video = Object.keys(legacy).length ? legacyVideo(legacy) : modernVideo(modern);
    if (video) videos.push(video);
    const continuation = object(object(object(entry.continuationItemRenderer).continuationEndpoint).continuationCommand);
    if (typeof continuation.token === 'string') continuationTokens.push(continuation.token);
    // Traverse layout containers only, not arbitrary menus, click commands or ads.
    const section = object(entry.itemSectionRenderer);
    const children = array(section.contents);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    const rich = object(entry.richItemRenderer);
    if (rich.content && typeof rich.content === 'object') stack.push(rich.content);
  }
  return { items, videos, continuationTokens };
}
