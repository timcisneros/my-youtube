// Use the same implementation for capability checks and buffer creation.
// iPhone Safari can expose only ManagedMediaSource.
export function mediaSourceClass() {
  for (var Source of [window.MediaSource, window.ManagedMediaSource]) {
    if (typeof Source === 'function' && typeof Source.isTypeSupported === 'function') return Source;
  }
  return null;
}

export function supportsMediaType(type) {
  var Source = mediaSourceClass();
  return !!Source && Source.isTypeSupported(type);
}

export function attachMediaSource(provider, onOpen) {
  var Source = mediaSourceClass();
  if (!Source) throw new Error('mse-unavailable');
  var video = provider.video;
  // WebKit requires an AirPlay alternative or disabled remote playback
  // before attaching a managed source. Keep this local to the media element.
  if (Source !== window.MediaSource && !video.disableRemotePlayback && !video.hasAttribute('disableremoteplayback')) {
    video.disableRemotePlayback = true;
    video.setAttribute('disableremoteplayback', '');
    provider.restoreRemotePlayback = true;
  }
  provider.mediaSource = new Source();
  provider.mediaSource.addEventListener('sourceopen', onOpen, { once: true });
  provider.objectUrl = URL.createObjectURL(provider.mediaSource);
  video.src = provider.objectUrl;
}

export function detachMediaSource(provider) {
  try {
    if (provider.mediaSource && provider.mediaSource.readyState === 'open') provider.mediaSource.endOfStream();
  } catch (e) {}
  if (provider.objectUrl) URL.revokeObjectURL(provider.objectUrl);
  if (provider.restoreRemotePlayback) {
    provider.video.disableRemotePlayback = false;
    provider.video.removeAttribute('disableremoteplayback');
    provider.restoreRemotePlayback = false;
  }
}
