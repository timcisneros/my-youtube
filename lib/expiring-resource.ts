type RefreshReason = 'initial' | 'missing' | 'stale-result' | 'use-error';

type ResolveContext<Resource> = {
  forceRefresh: boolean;
  reason: RefreshReason;
  previous: Resource | null;
};

type UseContext = {
  attempt: number;
  refreshed: boolean;
};

type ExpiringResourceOptions<Resource, Value> = {
  resolve: (context: ResolveContext<Resource>) => Promise<Resource | null> | Resource | null;
  use: (resource: Resource, context: UseContext) => Promise<Value> | Value;
  shouldRefresh?: (value: Value, resource: Resource) => boolean;
  shouldRefreshError?: (error: unknown, resource: Resource) => boolean;
  invalidate?: (
    resource: Resource,
    context: { reason: Exclude<RefreshReason, 'initial' | 'missing'>; value?: Value; error?: unknown },
  ) => Promise<void> | void;
  dispose?: (value: Value) => Promise<void> | void;
};

type ExpiringResourceResult<Resource, Value> = {
  resource: Resource | null;
  value: Value | undefined;
  refreshed: boolean;
  attempts: number;
};

// One lifecycle for every cached upstream locator: use the current generation,
// invalidate it only when its result proves stale, resolve one fresh generation,
// and retry exactly once. Callers retain control over what constitutes staleness
// (HTTP expiry, an empty parsed document, or another resource-specific signal).
async function useExpiringResource<Resource, Value>(
  options: ExpiringResourceOptions<Resource, Value>,
): Promise<ExpiringResourceResult<Resource, Value>> {
  let refreshed = false;
  let attempts = 0;
  let resource = await options.resolve({ forceRefresh: false, reason: 'initial', previous: null });
  if (!resource) {
    refreshed = true;
    resource = await options.resolve({ forceRefresh: true, reason: 'missing', previous: null });
  }
  if (!resource) return { resource: null, value: undefined, refreshed, attempts };

  while (true) {
    attempts++;
    try {
      const value = await options.use(resource, { attempt: attempts, refreshed });
      const stale = options.shouldRefresh ? options.shouldRefresh(value, resource) : false;
      if (!stale || refreshed) return { resource, value, refreshed, attempts };

      if (options.dispose) await options.dispose(value);
      if (options.invalidate) await options.invalidate(resource, { reason: 'stale-result', value });
      const previous = resource;
      refreshed = true;
      resource = await options.resolve({ forceRefresh: true, reason: 'stale-result', previous });
      if (!resource) return { resource: null, value: undefined, refreshed, attempts };
    } catch (error) {
      const stale = options.shouldRefreshError
        ? options.shouldRefreshError(error, resource)
        : false;
      if (!stale || refreshed) throw error;

      if (options.invalidate) await options.invalidate(resource, { reason: 'use-error', error });
      const previous = resource;
      refreshed = true;
      resource = await options.resolve({ forceRefresh: true, reason: 'use-error', previous });
      if (!resource) throw error;
    }
  }
}

type ExpiredStatusOptions = {
  includeNotFound?: boolean;
  includeRangeNotSatisfiable?: boolean;
};

function isExpiredResourceStatus(status: number, options: ExpiredStatusOptions = {}) {
  return status === 403
    || status === 410
    || (options.includeNotFound !== false && status === 404)
    || (options.includeRangeNotSatisfiable === true && status === 416);
}

type ExpiringHttpResourceOptions<Resource> = Omit<
  ExpiringResourceOptions<Resource, Response>,
  'shouldRefresh' | 'dispose'
> & {
  expiredStatusOptions?: ExpiredStatusOptions;
  shouldRefreshResponse?: (response: Response, resource: Resource) => boolean;
};

async function fetchExpiringHttpResource<Resource>(
  options: ExpiringHttpResourceOptions<Resource>,
) {
  return useExpiringResource<Resource, Response>({
    ...options,
    shouldRefresh: options.shouldRefreshResponse
      || ((response) => isExpiredResourceStatus(response.status, options.expiredStatusOptions)),
    dispose: async response => {
      await response.body?.cancel('expiring-resource-refresh').catch(() => {});
    },
  });
}

export {
  fetchExpiringHttpResource,
  isExpiredResourceStatus,
  useExpiringResource,
};
export type {
  ExpiredStatusOptions,
  ExpiringResourceOptions,
  ExpiringResourceResult,
  RefreshReason,
  ResolveContext,
};
