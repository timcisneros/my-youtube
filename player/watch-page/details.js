import { videoTitle } from '../../lib/video-title.js';

export function updateAdoptedLiveChat(adoptedPlaybackHandoff) {
  if (adoptedPlaybackHandoff?.isLive) {
    var adoptedChat = document.getElementById('player-live-chat');
    var adoptedMediaRow = document.getElementById('player-media-row');
    var adoptedComments = document.querySelector('.comments-section');
    var adoptedChatNeedsRestart = adoptedChat
      && (adoptedChat.dataset.mode !== 'live' || adoptedChat.hidden);
    if (adoptedComments) adoptedComments.hidden = true;
    if (adoptedChat) {
      adoptedChat.dataset.mode = 'live';
      adoptedChat.hidden = false;
      var adoptedChatHeading = adoptedChat.querySelector('.player-live-chat-header h2');
      if (adoptedChatHeading) adoptedChatHeading.textContent = 'Live chat';
    }
    if (adoptedMediaRow) adoptedMediaRow.classList.add('chat-visible');
    if (adoptedChatNeedsRestart) {
      if (window._cleanupLiveChat) window._cleanupLiveChat();
      if (typeof initLiveChat === 'function') initLiveChat();
    }
  }
}

export function createWatchDetails({
  bootstrap, videoId, signal, listen, addPlayerCleanup, setPageTimeout, setPlayerGlobal, isStreamLive
}) {
  function resolveInitialPlayerIdentity() {
    function applyIdentity(identity) {
      if (signal.aborted || !identity) return;
      var title = String(identity.title || '').trim();
      if (title && title !== bootstrap.videoId) {
        setResolvedPlayerTitle(title);
      }
      var channelTitle = String(identity.channelTitle || '').trim();
      if (channelTitle) {
        bootstrap.channelTitle = channelTitle;
        var channelEl = document.querySelector('.player-channel');
        if (channelEl && !channelEl.textContent.trim()) channelEl.textContent = channelTitle;
      }
      var categoryId = String(identity.categoryId || '').trim();
      if (categoryId) {
        var categoryEl = document.getElementById('player-category');
        if (categoryEl) {
          categoryEl.href = '/explore?uploadCategory=' + encodeURIComponent(categoryId);
          categoryEl.textContent = 'Upload category: ' + (String(identity.categoryTitle || '').trim() || categoryId);
          categoryEl.hidden = false;
        }
      }
    }
    setPlayerGlobal('__applyPlayerIdentity', applyIdentity);
    bootstrap.title = videoTitle(bootstrap.title, videoId);
    var titleEl = document.querySelector('.player-title');
    if (titleEl && !videoTitle(titleEl.textContent, videoId)) titleEl.textContent = '';
    if (bootstrap.title) setResolvedPlayerTitle(bootstrap.title);
    if (bootstrap.title || !bootstrap.videoId) return;
    setResolvedPlayerTitle(bootstrap.cardTitle);
    fetch('/watch/identity?v=' + encodeURIComponent(bootstrap.videoId), {
      headers: { Accept: 'application/json' },
      signal
    }).then(function (response) {
      if (!response.ok) throw new Error('Identity unavailable');
      return response.json();
    }).then(applyIdentity).catch(function (error) {
      if (!signal.aborted) console.warn('[player-identity]', error.message || error);
    });
  }

  // Linkify URLs in the description using safe DOM manipulation
  function linkifyDescription() {
    var el = document.getElementById('player-desc-text');
    if (!el || el.dataset.linkified) return;
    var text = el.textContent;
    if (!text.trim()) return;
    el.dataset.linkified = '1';
    var frag = document.createDocumentFragment();
    var urlRe = /(https?:\/\/[^\s]+)/g;
    var lastIdx = 0;
    var match;
    while ((match = urlRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
      }
      var a = document.createElement('a');
      var url = match[1];
      var localPath = window.youtubeUrlToLocal ? window.youtubeUrlToLocal(url) : null;
      if (localPath) {
        a.href = localPath;
      } else {
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
      }
      a.textContent = url;
      frag.appendChild(a);
      lastIdx = urlRe.lastIndex;
    }
    if (lastIdx < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
    el.textContent = '';
    el.appendChild(frag);
  }

  function setResolvedPlayerTitle(value) {
    var resolvedTitle = videoTitle(value, videoId);
    if (!resolvedTitle) return;
    var titleEl = document.querySelector('.player-title');
    if (titleEl) titleEl.textContent = resolvedTitle;
    document.title = resolvedTitle;
    if (window.__playerBootstrap) window.__playerBootstrap.title = resolvedTitle;
  }

  function applyDetails(d) {
    if (signal.aborted) return;
    if (Object.prototype.hasOwnProperty.call(d, 'autoplayNext') && window._setRecommendedNextVideo) {
      window._setRecommendedNextVideo(d.autoplayNext);
    }
    var statsEl = document.getElementById('player-stats');
    var dateEl = document.getElementById('player-date');
    var viewEl = document.getElementById('player-views');
    var likesEl = document.getElementById('player-likes');
    var descEl = document.getElementById('player-desc-text');
    var titleEl = document.querySelector('.player-title');
    var channelEl = document.querySelector('.player-channel');
    if (d.title) setResolvedPlayerTitle(d.title);
    if (channelEl && d.channelTitle) channelEl.textContent = d.channelTitle;
    if ('mediaSession' in navigator && typeof window.MediaMetadata === 'function' && (d.title || d.channelTitle)) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: videoTitle(d.title, videoId) || titleEl && titleEl.textContent || '',
          artist: d.channelTitle || channelEl && channelEl.textContent || '',
          artwork: [
            { src: '/api/stream/' + videoId + '/poster', sizes: '1280x720', type: 'image/jpeg' },
            { src: '/api/stream/' + videoId + '/thumb', sizes: '320x180', type: 'image/jpeg' }
          ]
        });
      } catch (e) {}
    }

    // Each optional stat owns its DOM node. A response containing only a
    // publication date must not depend on views/likes, and a partial live
    // snapshot must not erase fields that are already authoritative.
    function ensureStatElement(id, className, before) {
      var el = document.getElementById(id);
      if (el || !statsEl) return el;
      el = document.createElement('span');
      el.id = id;
      el.className = 'stat-item ' + className;
      statsEl.insertBefore(el, before && before.parentNode === statsEl ? before : null);
      return el;
    }
    function setStatContents(el, icon, label) {
      if (!el) return;
      el.innerHTML = icon;
      el.appendChild(document.createTextNode(' ' + label));
    }
    function formatStatCount(value) {
      if (value == null) return '';
      if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value)) return '';
      var text = String(value).trim();
      if (!text || /^(?:nan|[+-]?infinity|null|undefined)$/i.test(text)) return '';
      var digits = text.replace(/,/g, '');
      if (!/^\d+$/.test(digits)) return text;
      digits = digits.replace(/^0+(?=\d)/, '');
      return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }
    var viewIcon = '<svg class="stat-icon" viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
    var liveViewIcon = '<svg class="stat-icon" viewBox="0 0 24 24" width="16" height="16"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z" fill="currentColor"/></svg>';
    var likeIcon = '<svg class="stat-icon" viewBox="0 0 18 18" width="16" height="16" fill="currentColor" aria-hidden="true"><use href="#thumb-up-small"/></svg>';
    var incomingViewCount = d.viewCount != null ? formatStatCount(d.viewCount) : '';
    if (statsEl && incomingViewCount) {
      viewEl = viewEl || ensureStatElement('player-views', 'player-views', likesEl || dateEl);
      viewEl.dataset.viewCount = String(d.viewCount);
    } else if (viewEl && d.viewCountKind === 'concurrent' && d.viewCount == null) {
      viewEl.remove();
      viewEl = null;
    }
    var detailsLiveStatus = d.liveStatus || (viewEl && viewEl.dataset.liveStatus)
      || (window.__playerBootstrap && window.__playerBootstrap.liveStatus) || 'not_live';
    if ((!d.liveStatus || d.liveStatus === 'not_live') && isStreamLive()) detailsLiveStatus = 'is_live';
    var renderedViewCount = viewEl ? formatStatCount(viewEl.dataset.viewCount) : '';
    if (viewEl && renderedViewCount) {
      var isLive = detailsLiveStatus === 'is_live';
      viewEl.dataset.liveStatus = detailsLiveStatus;
      setStatContents(viewEl, isLive ? liveViewIcon : viewIcon,
        renderedViewCount + (isLive ? ' watching' : ''));
    }
    var incomingLikeCount = d.likeCount != null ? formatStatCount(d.likeCount) : '';
    if (statsEl && incomingLikeCount) {
      likesEl = likesEl || ensureStatElement('player-likes', 'player-likes', dateEl);
      likesEl.dataset.likeCount = String(d.likeCount);
      setStatContents(likesEl, likeIcon, incomingLikeCount);
    }
    // Use details publishedAt if available, otherwise preserve the
    // server-rendered value and refresh its live/VOD prefix independently.
    var pubDate = d.publishedAt || (dateEl && dateEl.dataset.published ? dateEl.dataset.published : '');
    if (statsEl && pubDate) {
      dateEl = dateEl || ensureStatElement('player-date', 'player-date', null);
      dateEl.dataset.published = pubDate;
      var datePrefix = detailsLiveStatus === 'is_live' ? 'Started '
        : detailsLiveStatus === 'was_live' ? 'Streamed '
        : detailsLiveStatus === 'post_live' ? 'Premiered ' : '';
      dateEl.dataset.datePrefix = datePrefix;
      dateEl.textContent = datePrefix + timeAgo(pubDate);
    }
    if (d.categoryId) {
      var categoryEl = document.getElementById('player-category');
      if (categoryEl) {
        categoryEl.href = '/explore?uploadCategory=' + encodeURIComponent(d.categoryId);
        categoryEl.textContent = 'Upload category: ' + (d.categoryTitle || d.categoryId);
        categoryEl.hidden = false;
      }
    }

    // Live metadata arrives on the shared event stream.
    if (detailsLiveStatus === 'is_live' || detailsLiveStatus === 'is_upcoming' || d.detailsComplete === false) {
      var cs = document.querySelector('.comments-section');
      if (cs) {
        var commentsWereHidden = cs.hidden;
        cs.hidden = detailsLiveStatus === 'is_live';
        if (commentsWereHidden && !cs.hidden && typeof initComments === 'function') initComments();
      }
      detailsShouldRefresh = true;
      startDetailsRefresh();
    } else {
      detailsShouldRefresh = false;
      stopDetailsRefresh();
    }

    // Live broadcasts show current chat; completed broadcasts and
    // premieres use timestamp-synchronized chat replay.
    var chatSection = document.getElementById('player-live-chat');
    var mediaRow = document.getElementById('player-media-row');
    if (chatSection) {
      var showChat = detailsLiveStatus === 'is_live'
        || detailsLiveStatus === 'was_live'
        || detailsLiveStatus === 'post_live';
      var nextChatMode = detailsLiveStatus === 'is_live' ? 'live' : 'replay';
      var chatModeChanged = chatSection.dataset.mode !== nextChatMode;
      if ((!showChat || chatModeChanged) && window._cleanupLiveChat) {
        window._cleanupLiveChat();
        window._cleanupLiveChat = null;
      }
      chatSection.dataset.mode = nextChatMode;
      chatSection.hidden = !showChat;
      if (mediaRow) mediaRow.classList.toggle('chat-visible', showChat);
      if (showChat && typeof initLiveChat === 'function') initLiveChat();
    }

    // Description
    if (d.description && descEl && descEl.textContent !== d.description) {
      delete descEl.dataset.linkified;
      descEl.textContent = d.description;
      linkifyDescription();
      if (window._linkifyDescriptionTimestamps) window._linkifyDescriptionTimestamps();
    }

    // @handle links
    if (d.descriptionLinks && d.descriptionLinks.length && descEl) {
      var walker = document.createTreeWalker(descEl, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        for (var li = 0; li < d.descriptionLinks.length; li++) {
          var link = d.descriptionLinks[li];
          var idx = node.textContent.indexOf(link.text);
          if (idx === -1) continue;
          var before = node.textContent.slice(0, idx);
          var after = node.textContent.slice(idx + link.text.length);
          var a = document.createElement('a');
          a.href = link.channelHandle ? '/' + link.channelHandle : '/channel/' + link.channelId;
          a.textContent = link.text;
          var parent = node.parentNode;
          if (before) parent.insertBefore(document.createTextNode(before), node);
          parent.insertBefore(a, node);
          node.textContent = after;
          d.descriptionLinks.splice(li, 1);
          break;
        }
      }
    }

    // Channel link + avatar
    if (d.channelId) {
      var chEl = document.querySelector('.player-channel');
      var channelHref = d.channelHandle ? '/' + d.channelHandle : '/channel/' + d.channelId;
      if (chEl) {
        var row = chEl.closest('.player-channel-row');
        var channelLink = chEl.closest('a');
        if (channelLink) {
          channelLink.href = channelHref;
        } else {
          channelLink = document.createElement('a');
          channelLink.href = channelHref;
          channelLink.className = 'player-channel';
          channelLink.textContent = chEl.textContent;
          chEl.replaceWith(channelLink);
        }
        if (row) {
          var avatar = row.querySelector('.player-channel-avatar');
          if (!avatar) {
            avatar = document.createElement('img');
            avatar.alt = '';
            avatar.className = 'player-channel-avatar';
            avatar.loading = 'lazy';
            avatar.width = 36;
            avatar.height = 36;
            row.insertBefore(avatar, row.firstChild);
          }
          var avatarSrc = '/channel/' + d.channelId + '/avatar';
          if (avatar.getAttribute('src') !== avatarSrc) avatar.src = avatarSrc;
        }
      }
    }
      if (d.subscriberCount != null) {
        var subsEl = document.getElementById('player-subs');
        var label = formatStatCount(d.subscriberCount);
        if (subsEl && label) {
          subsEl.dataset.subscriberCount = String(d.subscriberCount);
          subsEl.textContent = label + ' subscribers';
        }
      }
  }

  var detailsLoadPromise = null;
  function fetchPlayerDetails(attempt) {
    return fetch('/watch/details?v=' + videoId + '', { signal })
      .then(function(r) {
        if (!r.ok) {
          var error = new Error('Details unavailable');
          error.status = r.status;
          throw error;
        }
        return r.json();
      })
      .catch(function(err) {
        if (signal.aborted) throw err;
        var status = Number(err && err.status) || 0;
        var transient = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
        if (transient && attempt < 3) {
          return new Promise(function(resolve) {
            function finish() {
              signal.removeEventListener('abort', finish);
              resolve();
            }
            signal.addEventListener('abort', finish, { once: true });
            setPageTimeout(finish, attempt * 500);
          }).then(function() {
            if (signal.aborted) throw signal.reason;
            return fetchPlayerDetails(attempt + 1);
          });
        }
        throw err;
      });
  }
  function loadDetails() {
    if (signal.aborted) return Promise.resolve(null);
    if (detailsLoadPromise) return detailsLoadPromise;
    // Subscribe before the request so extraction or enrichment completing
    // during the REST response cannot be missed. This stream is demand-bound
    // to the visible watch page and closes after complete VOD details.
    detailsShouldRefresh = true;
    startDetailsRefresh();
    detailsLoadPromise = fetchPlayerDetails(1)
      .then(function(d) {
        applyDetails(d);
        return d;
      })
      .catch(function(err) {
        detailsLoadPromise = null;
        if (!signal.aborted) console.warn('[details] fetch failed:', err.message || err);
        return null;
      });
    return detailsLoadPromise;
  }
  // Live snapshots belong to this page's subscription.
  var detailsSource = null;
  var detailsShouldRefresh = false;
  function stopDetailsRefresh() {
    if (!detailsSource) return;
    var source = detailsSource;
    detailsSource = null;
    source.close();
    if (window._detailsSource === source) setPlayerGlobal('_detailsSource', null);
  }

  function startDetailsRefresh() {
    if (signal.aborted || detailsSource || !window.EventSource || document.hidden || !detailsShouldRefresh) return;
    var source = new EventSource('/api/events/video-details/' + videoId + '');
    detailsSource = source;
    setPlayerGlobal('_detailsSource', source);
    source.addEventListener('details', function(event) {
      if (detailsSource !== source) return;
      try { applyDetails(JSON.parse(event.data)); } catch (e) {}
    });
    source.addEventListener('expired', function() {
      if (detailsSource !== source) return;
      stopDetailsRefresh();
      startDetailsRefresh();
    });
    source.addEventListener('failed', function() {
      if (detailsSource !== source) return;
      detailsShouldRefresh = false;
      stopDetailsRefresh();
    });
    source.onerror = function() {
      if (detailsSource === source && document.hidden) stopDetailsRefresh();
    };
  }

  function onDetailsVisibilityChange() {
    if (document.hidden) stopDetailsRefresh();
    else {
      startDetailsRefresh();
      if (!detailsLoadPromise) loadDetails();
    }
  }

  function scheduleDetails() {
    // An idle request with a bounded fallback keeps metadata independent of
    // manifest startup and allows the player to yield on low-end devices.
    setPageTimeout(function () {
      if (signal.aborted) return;
      setPlayerGlobal('_loadDetails', loadDetails);
      setPlayerGlobal('_detailsSource', null);
      if (window._detailsVisibilityHandler) {
        document.removeEventListener('visibilitychange', window._detailsVisibilityHandler);
      }
      setPlayerGlobal('_detailsVisibilityHandler', onDetailsVisibilityChange);
      listen(document, 'visibilitychange', onDetailsVisibilityChange);

      function loadInitialPlayerDetails() {
        if (!document.hidden) loadDetails();
      }
      // On single-extractor hosts playback.js already starts details on
      // playing. Leave a deadline for paused, blocked or failed playback.
      if (bootstrap.deferQueuePreload) {
        setPageTimeout(loadInitialPlayerDetails, 2500);
        return;
      }
      if (window.requestIdleCallback) {
        var task = window.requestIdleCallback(loadInitialPlayerDetails, { timeout: 1000 });
        addPlayerCleanup(function () {
          if (window.cancelIdleCallback) window.cancelIdleCallback(task);
        });
      } else {
        setPageTimeout(loadInitialPlayerDetails, 250);
      }
    }, 0);
  }

  function onPlaybackReady() {
    if (isStreamLive()) applyDetails({ liveStatus: 'is_live' });
  }

  addPlayerCleanup(stopDetailsRefresh);

  resolveInitialPlayerIdentity();
  linkifyDescription();
  return { setResolvedPlayerTitle, scheduleDetails, loadDetails, onPlaybackReady };
}
