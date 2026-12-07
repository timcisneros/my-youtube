interface VideoTopic {
  topicKey: string;
  title: string;
  confidence: number;
  source: string;
  modelVersion: string;
}

interface TopicSeed {
  title: string;
  aliases: readonly string[];
}

const DERIVED_TOPIC_MODEL_VERSION = 'keyword-taxonomy-v1';
const UPSTREAM_TOPIC_MODEL_VERSION = 'youtube-topic-details-v1';
const MAX_VIDEO_TOPICS = 12;

// A compact, multi-label fallback for videos whose upstream response does not
// expose topicDetails. These are interests rather than upload categories: a
// video may match several, and every result carries a confidence/provenance.
const topicSeeds: readonly TopicSeed[] = Object.freeze([
  { title: 'Music', aliases: ['music', 'song', 'album', 'concert', 'guitar', 'piano', 'hip hop', 'rock band'] },
  { title: 'Gaming', aliases: ['gaming', 'gameplay', 'video game', 'xbox', 'playstation', 'nintendo', 'steam'] },
  { title: 'Sports', aliases: ['sports', 'football', 'soccer', 'basketball', 'baseball', 'hockey', 'tennis', 'golf'] },
  { title: 'Technology', aliases: ['technology', 'tech', 'software', 'hardware', 'computer', 'smartphone', 'programming', 'coding'] },
  { title: 'Science', aliases: ['science', 'physics', 'chemistry', 'biology', 'astronomy', 'space', 'research'] },
  { title: 'Education', aliases: ['education', 'tutorial', 'lesson', 'course', 'learn', 'explained', 'how to'] },
  { title: 'News', aliases: ['news', 'breaking news', 'current events', 'report', 'journalism'] },
  { title: 'Politics', aliases: ['politics', 'political', 'election', 'government', 'congress', 'parliament', 'policy'] },
  { title: 'Business', aliases: ['business', 'entrepreneur', 'startup', 'marketing', 'economy', 'economics'] },
  { title: 'Finance', aliases: ['finance', 'investing', 'investment', 'stocks', 'crypto', 'banking', 'money'] },
  { title: 'Film & Television', aliases: ['film', 'movie', 'television', 'tv show', 'cinema', 'trailer', 'animation'] },
  { title: 'Comedy', aliases: ['comedy', 'comedian', 'funny', 'sketch', 'stand up'] },
  { title: 'Food', aliases: ['food', 'cooking', 'recipe', 'restaurant', 'baking', 'chef'] },
  { title: 'Travel', aliases: ['travel', 'tourism', 'vacation', 'trip', 'destination', 'hotel'] },
  { title: 'Health', aliases: ['health', 'medical', 'medicine', 'wellness', 'mental health', 'nutrition'] },
  { title: 'Fitness', aliases: ['fitness', 'workout', 'exercise', 'gym', 'running', 'training'] },
  { title: 'Fashion', aliases: ['fashion', 'clothing', 'style', 'outfit', 'designer'] },
  { title: 'Beauty', aliases: ['beauty', 'makeup', 'skincare', 'cosmetics', 'hair'] },
  { title: 'Vehicles', aliases: ['car', 'cars', 'vehicle', 'automotive', 'motorcycle', 'truck', 'racing'] },
  { title: 'Pets & Animals', aliases: ['pet', 'pets', 'animal', 'animals', 'dog', 'cat', 'wildlife'] },
  { title: 'History', aliases: ['history', 'historical', 'ancient', 'archaeology', 'war history'] },
  { title: 'Art & Design', aliases: ['art', 'artist', 'design', 'drawing', 'painting', 'photography', 'architecture'] },
]);

const topicSeedsByAlias = new Map<string, TopicSeed[]>();
for (const seed of topicSeeds) {
  for (const alias of seed.aliases) {
    const seeds = topicSeedsByAlias.get(alias);
    if (seeds) seeds.push(seed);
    else topicSeedsByAlias.set(alias, [seed]);
  }
}
const phraseAliases = [...topicSeedsByAlias.keys()].filter(alias => alias.includes(' '));
const TITLE_MATCH = 1;
const TAG_MATCH = 2;
const DESCRIPTION_MATCH = 4;

const uploadCategoryTopics = new Map<string, string>([
  ['film & animation', 'Film & Television'],
  ['autos & vehicles', 'Vehicles'],
  ['music', 'Music'],
  ['pets & animals', 'Pets & Animals'],
  ['sports', 'Sports'],
  ['travel & events', 'Travel'],
  ['gaming', 'Gaming'],
  ['comedy', 'Comedy'],
  ['news & politics', 'News'],
  ['howto & style', 'Education'],
  ['education', 'Education'],
  ['science & technology', 'Science'],
]);

const curatedYouTubeTopicTitles = new Map<string, string>([
  ['/m/04rlf', 'Music'], ['/m/0bzvm2', 'Gaming'], ['/m/06ntj', 'Sports'],
  ['/m/02jjt', 'Entertainment'], ['/m/019_rr', 'Lifestyle'], ['/m/098wr', 'Society'],
  ['/m/07c1v', 'Technology'], ['/m/01k8wb', 'Knowledge'], ['/m/05qt0', 'Politics'],
  ['/m/09s1f', 'Business'], ['/m/0kt51', 'Health'], ['/m/02wbm', 'Food'],
  ['/m/027x7n', 'Fitness'], ['/m/032tl', 'Fashion'], ['/m/068hy', 'Pets'],
  ['/m/07bxq', 'Tourism'], ['/m/07yv9', 'Vehicles'], ['/m/09kqc', 'Humor'],
  ['/m/02vxn', 'Movies'], ['/m/0f2f9', 'TV shows'],
]);

function normalizedTopicTitle(value: unknown): string {
  if (!value) return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[_\s]+/g, ' ')
    .trim()
    .slice(0, 120);
}

function normalizeTopicKey(value: unknown): string {
  return normalizedTopicTitle(value)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function clampConfidence(value: unknown): number {
  const confidence = Number(value);
  return Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0;
}

function topicTitleFromWikipediaUrl(value: unknown): string {
  try {
    const url = new URL(String(value || ''));
    if (!/(^|\.)wikipedia\.org$/i.test(url.hostname)) return '';
    const marker = '/wiki/';
    const index = url.pathname.indexOf(marker);
    if (index < 0) return '';
    return normalizedTopicTitle(decodeURIComponent(url.pathname.slice(index + marker.length)));
  } catch {
    return '';
  }
}

function normalizeVideoTopic(topic: Partial<VideoTopic>): VideoTopic | null {
  const title = normalizedTopicTitle(topic.title);
  const topicKey = normalizeTopicKey(topic.topicKey || title);
  const source = normalizeTopicKey(topic.source).slice(0, 40);
  const modelVersion = String(topic.modelVersion || '').trim().slice(0, 80);
  if (!title || !topicKey || !source || !modelVersion) return null;
  return { topicKey, title, confidence: clampConfidence(topic.confidence), source, modelVersion };
}

function deduplicateTopics(topics: Array<VideoTopic | null>): VideoTopic[] {
  const byKey = new Map<string, VideoTopic>();
  for (const topic of topics) {
    if (!topic) continue;
    const existing = byKey.get(topic.topicKey);
    if (!existing || topic.confidence > existing.confidence) byKey.set(topic.topicKey, topic);
  }
  return [...byKey.values()]
    .sort((a, b) => b.confidence - a.confidence || a.title.localeCompare(b.title))
    .slice(0, MAX_VIDEO_TOPICS);
}

function extractUpstreamVideoTopics(input: {
  topicCategories?: unknown;
  relevantTopicIds?: unknown;
  topicDetails?: unknown;
} | null | undefined): VideoTopic[] {
  const details = input?.topicDetails && typeof input.topicDetails === 'object'
    ? input.topicDetails as { topicCategories?: unknown; relevantTopicIds?: unknown }
    : input;
  const categories = Array.isArray(details?.topicCategories) ? details.topicCategories : [];
  const ids = Array.isArray(details?.relevantTopicIds) ? details.relevantTopicIds : [];
  const topics: Array<VideoTopic | null> = [];
  for (const category of categories) {
    const title = topicTitleFromWikipediaUrl(category) || normalizedTopicTitle(category);
    topics.push(normalizeVideoTopic({
      topicKey: title,
      title,
      confidence: 1,
      source: 'youtube',
      modelVersion: UPSTREAM_TOPIC_MODEL_VERSION,
    }));
  }
  for (const rawId of ids) {
    const id = String(rawId || '').trim();
    const title = curatedYouTubeTopicTitles.get(id);
    if (!title) continue;
    topics.push(normalizeVideoTopic({
      topicKey: title,
      title,
      confidence: 0.9,
      source: 'youtube',
      modelVersion: UPSTREAM_TOPIC_MODEL_VERSION,
    }));
  }
  return deduplicateTopics(topics);
}

function collectTopicAliases(text: string, field: number, matches: Map<string, number>) {
  // Single-word aliases use ASCII word boundaries. Multi-word aliases retain
  // substring matching within each field, including each individual tag.
  for (const word of text.match(/[a-z0-9]+/g) || []) {
    if (topicSeedsByAlias.has(word)) matches.set(word, (matches.get(word) || 0) | field);
  }
  if (text.includes(' ')) {
    for (const phrase of phraseAliases) {
      if (text.includes(phrase)) matches.set(phrase, (matches.get(phrase) || 0) | field);
    }
  }
}

const derivedTopicMetadata = new Map(
  [...new Set([...topicSeeds.map(seed => seed.title), ...uploadCategoryTopics.values()])].map(title => [
    title,
    { topicKey: normalizeTopicKey(title), title, source: 'derived', modelVersion: DERIVED_TOPIC_MODEL_VERSION },
  ]),
);

function deriveVideoTopics(input: {
  title?: unknown;
  tags?: unknown;
  description?: unknown;
  uploadCategoryTitle?: unknown;
}): VideoTopic[] {
  const matches = new Map<string, number>();
  collectTopicAliases(normalizedTopicTitle(input.title).toLowerCase(), TITLE_MATCH, matches);
  if (Array.isArray(input.tags)) {
    for (const tag of input.tags.slice(0, 50)) {
      collectTopicAliases(normalizedTopicTitle(tag).toLowerCase(), TAG_MATCH, matches);
    }
  }
  collectTopicAliases(
    normalizedTopicTitle(String(input.description || '').slice(0, 2000)).toLowerCase(),
    DESCRIPTION_MATCH,
    matches,
  );

  const matchedSeeds = new Set<TopicSeed>();
  for (const alias of matches.keys()) {
    for (const seed of topicSeedsByAlias.get(alias)!) matchedSeeds.add(seed);
  }
  const topics: VideoTopic[] = [];
  for (const seed of matchedSeeds) {
    let score = 0;
    for (const alias of seed.aliases) {
      const fields = matches.get(alias) || 0;
      if (fields & TITLE_MATCH) score += 0.48;
      if (fields & TAG_MATCH) score += 0.30;
      if (fields & DESCRIPTION_MATCH) score += 0.12;
    }
    if (score >= 0.3) {
      topics.push({ ...derivedTopicMetadata.get(seed.title)!, confidence: Math.min(0.88, score) });
    }
  }
  const categoryTitle = normalizedTopicTitle(input.uploadCategoryTitle).toLowerCase();
  const categoryTopic = uploadCategoryTopics.get(categoryTitle);
  if (categoryTopic) topics.push({ ...derivedTopicMetadata.get(categoryTopic)!, confidence: 0.28 });
  return topics.length > 1 ? deduplicateTopics(topics) : topics;
}

export {
  DERIVED_TOPIC_MODEL_VERSION,
  UPSTREAM_TOPIC_MODEL_VERSION,
  deriveVideoTopics,
  extractUpstreamVideoTopics,
  normalizeTopicKey,
};
export type { VideoTopic };
