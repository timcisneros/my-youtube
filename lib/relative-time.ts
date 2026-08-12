function formatRelativeTime(value: string | number | Date, now = Date.now()): string {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return '';
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  const weeks = Math.floor(days / 7);
  if (days < 30) return `${weeks} ${weeks === 1 ? 'week' : 'weeks'} ago`;
  const current = new Date(now);
  const published = new Date(timestamp);
  let months = (current.getUTCFullYear() - published.getUTCFullYear()) * 12
    + current.getUTCMonth() - published.getUTCMonth();
  const currentMonthProgress = [
    current.getUTCDate(), current.getUTCHours(), current.getUTCMinutes(),
    current.getUTCSeconds(), current.getUTCMilliseconds(),
  ];
  const publishedMonthProgress = [
    published.getUTCDate(), published.getUTCHours(), published.getUTCMinutes(),
    published.getUTCSeconds(), published.getUTCMilliseconds(),
  ];
  for (let index = 0; index < currentMonthProgress.length; index++) {
    if (currentMonthProgress[index] === publishedMonthProgress[index]) continue;
    if (currentMonthProgress[index] < publishedMonthProgress[index]) months--;
    break;
  }
  months = Math.max(0, months);
  if (months === 0) return `${weeks} ${weeks === 1 ? 'week' : 'weeks'} ago`;
  if (months < 12) return `${months} ${months === 1 ? 'month' : 'months'} ago`;
  const years = Math.floor(months / 12);
  return `${years} ${years === 1 ? 'year' : 'years'} ago`;
}

export { formatRelativeTime };
