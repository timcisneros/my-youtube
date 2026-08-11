import { channelHandleFromUrl } from '../lib/channel-handle.js';

interface ChannelBrowseInfo {
  channelId: string;
  channelHandle?: string;
  title: string;
  thumbnail: string;
  description?: string;
  subscriberCountText?: string;
  videoCountText?: string;
  banner?: string;
  verified?: boolean;
  country?: string;
  joinedDateText?: string;
  viewCountText?: string;
  links?: Array<{ title: string; url: string }>;
  keywords?: string;
}

interface ThumbnailSource {
  url?: string;
}

interface TextValue {
  content?: string;
  simpleText?: string;
  text?: string;
  runs?: Array<{ text?: string }>;
}

interface ChannelBrowsePayload {
  metadata?: {
    channelMetadataRenderer?: {
      title?: string;
      description?: string;
      vanityChannelUrl?: string;
      keywords?: string;
      avatar?: { thumbnails?: ThumbnailSource[] };
    };
  };
  header?: {
    pageHeaderRenderer?: {
      content?: {
        pageHeaderViewModel?: {
          title?: {
            dynamicTextViewModel?: {
              text?: { content?: string };
              rendererContext?: { accessibilityContext?: { label?: string } };
            };
            text?: string;
          };
          pageTitle?: string;
          image?: {
            decoratedAvatarViewModel?: {
              avatar?: {
                avatarViewModel?: { image?: { sources?: ThumbnailSource[] } };
              };
            };
          };
          metadata?: {
            contentMetadataViewModel?: {
              metadataRows?: Array<{ metadataParts?: Array<{ text?: TextValue }> }>;
            };
          };
          banner?: {
            imageBannerViewModel?: { image?: { sources?: ThumbnailSource[] } };
          };
        };
      };
    };
    c4TabbedHeaderRenderer?: {
      title?: string;
      avatar?: { thumbnails?: ThumbnailSource[] };
      banner?: { thumbnails?: ThumbnailSource[] };
      subscriberCountText?: TextValue;
      videosCountText?: TextValue;
      channelHandleText?: TextValue;
    };
  };
}

function textValue(value?: TextValue): string {
  if (!value) return '';
  return value.content || value.simpleText || value.text
    || value.runs?.map(run => run.text || '').join('') || '';
}

function parseChannelBrowseMetadata(data: unknown, channelId: string): ChannelBrowseInfo | null {
  const browse = data as ChannelBrowsePayload | null;
  const metadata = browse?.metadata?.channelMetadataRenderer;
  const pageHeader = browse?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel;
  const legacyHeader = browse?.header?.c4TabbedHeaderRenderer;
  const pageHeaderTitle = pageHeader?.title?.dynamicTextViewModel?.text?.content
    || pageHeader?.title?.text
    || pageHeader?.pageTitle;
  const metadataThumbnails = metadata?.avatar?.thumbnails || [];
  const pageHeaderSources = pageHeader?.image?.decoratedAvatarViewModel?.avatar
    ?.avatarViewModel?.image?.sources || [];
  const legacyThumbnails = legacyHeader?.avatar?.thumbnails || [];
  const metadataParts = pageHeader?.metadata?.contentMetadataViewModel?.metadataRows
    ?.flatMap(row => row.metadataParts || []) || [];
  const metadataTexts = metadataParts.map(part => textValue(part.text)).filter(Boolean);
  const title = metadata?.title || pageHeaderTitle || legacyHeader?.title || '';
  const thumbnail = metadataThumbnails.at(-1)?.url
    || pageHeaderSources.at(-1)?.url
    || legacyThumbnails.at(-1)?.url
    || '';
  if (!title && !thumbnail) return null;
  const channelHandle = metadataTexts.find(value => /^@[A-Za-z0-9._-]+$/.test(value))
    || textValue(legacyHeader?.channelHandleText)
    || channelHandleFromUrl(metadata?.vanityChannelUrl);
  const subscriberCountText = metadataTexts.find(value => /\bsubscribers?\b/i.test(value))
    || textValue(legacyHeader?.subscriberCountText);
  const videoCountText = metadataTexts.find(value => /\bvideos?\b/i.test(value))
    || textValue(legacyHeader?.videosCountText);
  const bannerSources = pageHeader?.banner?.imageBannerViewModel?.image?.sources || [];
  const legacyBannerSources = legacyHeader?.banner?.thumbnails || [];
  const banner = bannerSources.at(-1)?.url || legacyBannerSources.at(-1)?.url || '';
  const verified = /\bverified\b/i.test(
    pageHeader?.title?.dynamicTextViewModel?.rendererContext?.accessibilityContext?.label || '',
  );
  const description = metadata?.description || '';
  return {
    channelId,
    title,
    thumbnail,
    ...(description ? { description } : {}),
    ...(channelHandle ? { channelHandle } : {}),
    ...(subscriberCountText ? { subscriberCountText } : {}),
    ...(videoCountText ? { videoCountText } : {}),
    ...(banner ? { banner } : {}),
    ...(verified ? { verified: true } : {}),
    ...(metadata?.keywords ? { keywords: metadata.keywords } : {}),
  };
}

export { parseChannelBrowseMetadata };
export type { ChannelBrowseInfo };
