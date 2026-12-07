interface YouTubeVideoCategory {
  id: string;
  title: string;
  assignable: boolean;
}

// YouTube category IDs are durable resource identities. The first group is
// the current uploader-facing taxonomy; the remaining IDs are retained so an
// older or region-specific upstream response is never collapsed into a made-
// up local category. Titles returned by YouTube still take precedence.
const youtubeVideoCategories: readonly YouTubeVideoCategory[] = Object.freeze([
  { id: '1', title: 'Film & Animation', assignable: true },
  { id: '2', title: 'Autos & Vehicles', assignable: true },
  { id: '10', title: 'Music', assignable: true },
  { id: '15', title: 'Pets & Animals', assignable: true },
  { id: '17', title: 'Sports', assignable: true },
  { id: '19', title: 'Travel & Events', assignable: true },
  { id: '20', title: 'Gaming', assignable: true },
  { id: '22', title: 'People & Blogs', assignable: true },
  { id: '23', title: 'Comedy', assignable: true },
  { id: '24', title: 'Entertainment', assignable: true },
  { id: '25', title: 'News & Politics', assignable: true },
  { id: '26', title: 'Howto & Style', assignable: true },
  { id: '27', title: 'Education', assignable: true },
  { id: '28', title: 'Science & Technology', assignable: true },
  { id: '29', title: 'Nonprofits & Activism', assignable: true },
  { id: '18', title: 'Short Movies', assignable: false },
  { id: '21', title: 'Videoblogging', assignable: false },
  { id: '30', title: 'Movies', assignable: false },
  { id: '31', title: 'Anime/Animation', assignable: false },
  { id: '32', title: 'Action/Adventure', assignable: false },
  { id: '33', title: 'Classics', assignable: false },
  { id: '34', title: 'Comedy', assignable: false },
  { id: '35', title: 'Documentary', assignable: false },
  { id: '36', title: 'Drama', assignable: false },
  { id: '37', title: 'Family', assignable: false },
  { id: '38', title: 'Foreign', assignable: false },
  { id: '39', title: 'Horror', assignable: false },
  { id: '40', title: 'Sci-Fi/Fantasy', assignable: false },
  { id: '41', title: 'Thriller', assignable: false },
  { id: '42', title: 'Shorts', assignable: false },
  { id: '43', title: 'Shows', assignable: false },
  { id: '44', title: 'Trailers', assignable: false },
]);

const categoryById = new Map(youtubeVideoCategories.map(category => [category.id, category]));
const normalizedTitle = (value: unknown) => String(value || '')
  .trim()
  .toLocaleLowerCase('en-US')
  .replace(/\s*&\s*/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();
const categoryIdByTitle = new Map<string, string>();
for (const category of youtubeVideoCategories) {
  // ID 23 is the uploader category; ID 34 is a legacy movie genre with the
  // same English title, so the assignable identity wins title-only lookups.
  const key = normalizedTitle(category.title);
  if (!categoryIdByTitle.has(key) || category.assignable) categoryIdByTitle.set(key, category.id);
}
categoryIdByTitle.set('how to and style', '26');
categoryIdByTitle.set('non profits and activism', '29');
categoryIdByTitle.set('science and tech', '28');

function normalizeYouTubeCategoryId(value: unknown): string {
  const id = String(value || '').trim();
  return /^\d{1,3}$/.test(id) ? String(Number(id)) : '';
}

function getYouTubeVideoCategory(value: unknown): YouTubeVideoCategory | null {
  const id = normalizeYouTubeCategoryId(value);
  return id ? categoryById.get(id) || null : null;
}

function normalizeYouTubeVideoCategory(input: {
  id?: unknown;
  title?: unknown;
} | null | undefined): { categoryId: string; categoryTitle: string } {
  const rawTitle = String(input?.title || '').trim().slice(0, 120);
  let categoryId = normalizeYouTubeCategoryId(input?.id);
  if (!categoryId && rawTitle) categoryId = categoryIdByTitle.get(normalizedTitle(rawTitle)) || '';
  const known = categoryId ? categoryById.get(categoryId) : undefined;
  return {
    categoryId,
    categoryTitle: rawTitle || known?.title || '',
  };
}

function listAssignableYouTubeVideoCategories(): readonly YouTubeVideoCategory[] {
  return youtubeVideoCategories.filter(category => category.assignable);
}

export {
  getYouTubeVideoCategory,
  listAssignableYouTubeVideoCategories,
  normalizeYouTubeCategoryId,
  normalizeYouTubeVideoCategory,
};
