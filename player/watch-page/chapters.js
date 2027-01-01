import { formatTime } from './timeline.js';

export function installWatchChapters({
  controls, timeline, video, videoId, playerSeekTo, getStreamToken, signal, listen, setPlayerGlobal,
  setPlayerTimeout, clearPlayerTimeout, withPlayerRequestDeadline
}) {
  var chapters = [];
  var currentIdx = null;
  var chapterIndicator = null;

  function findChapter(time) {
    var lo = 0, hi = chapters.length - 1, result = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (chapters[mid].start_time <= time) { result = mid; lo = mid + 1; }
      else { hi = mid - 1; }
    }
    return result;
  }

  function renderIndicator() {
    chapterIndicator = document.createElement('div');
    chapterIndicator.className = 'current-chapter';
    var chapterText = document.createElement('span');
    chapterText.className = 'current-chapter-text';
    chapterIndicator.appendChild(chapterText);
    var chapterCaret = document.createElement('span');
    chapterCaret.className = 'current-chapter-caret';
    chapterCaret.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z" fill="#aaa"/></svg>';
    chapterIndicator.appendChild(chapterCaret);
    chapterIndicator.addEventListener('click', function () {
      var wasOpen = !chapterMenu.classList.contains('player-menu-hidden');
      if (wasOpen) controls.closeAllMenus();
      else controls.showPlayerMenu(chapterMenu);
    });
    controls.addChapterIndicator(chapterIndicator);
  }

  // Chapter menu
  var chapterMenu = document.createElement('div');
  chapterMenu.className = 'player-chapter-menu player-menu-hidden';
  controls.addMenu(chapterMenu);

  function renderChapterList() {
    chapterMenu.innerHTML = '';
    for (var i = 0; i < chapters.length; i++) {
      (function (idx) {
        var btn = document.createElement('button');
        btn.className = 'chapter-menu-item';
        btn.dataset.idx = idx;
        var timeSpan = document.createElement('span');
        timeSpan.className = 'chapter-menu-time';
        timeSpan.textContent = formatTime(chapters[idx].start_time);
        var titleSpan = document.createElement('span');
        titleSpan.className = 'chapter-menu-title';
        titleSpan.textContent = chapters[idx].title;
        btn.appendChild(timeSpan);
        btn.appendChild(titleSpan);
        btn.addEventListener('click', function () {
          playerSeekTo(chapters[idx].start_time);
          controls.closeAllMenus();
        });
        chapterMenu.appendChild(btn);
      })(i);
    }
  }

  var _tsClickAttached = false;
  setPlayerGlobal('_linkifyDescriptionTimestamps', linkifyDescriptionTimestamps);
  function linkifyDescriptionTimestamps() {
    var pre = document.querySelector('.player-description pre');
    if (!pre || !pre.textContent.trim()) return;
    var tsRe = /(?:^|[\s(])(\d{1,2}:(?:\d{2}:)?\d{2})(?=[\s,.)!?\-]|$)/g;
    // Collect text nodes not inside <a> tags
    var textNodes = [];
    var walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    var n;
    while ((n = walker.nextNode())) {
      if (n.parentNode.tagName !== 'A') textNodes.push(n);
    }
    for (var ti = 0; ti < textNodes.length; ti++) {
      var node = textNodes[ti];
      var text = node.textContent;
      tsRe.lastIndex = 0;
      var frag = document.createDocumentFragment();
      var lastIdx = 0;
      var m;
      while ((m = tsRe.exec(text)) !== null) {
        var ts = m[1];
        var idx = m.index + m[0].indexOf(ts);
        if (idx > lastIdx) frag.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
        var parts = ts.split(':').map(Number);
        var sec = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
        var a = document.createElement('a');
        a.className = 'desc-timestamp';
        a.dataset.time = sec;
        a.textContent = ts;
        frag.appendChild(a);
        lastIdx = idx + ts.length;
      }
      if (lastIdx > 0) {
        if (lastIdx < text.length) frag.appendChild(document.createTextNode(text.slice(lastIdx)));
        node.parentNode.replaceChild(frag, node);
      }
    }
    if (!_tsClickAttached) {
      _tsClickAttached = true;
      listen(pre, 'click', function (e) {
        var link = e.target.closest('.desc-timestamp');
        if (!link) return;
        e.preventDefault();
        playerSeekTo(parseFloat(link.dataset.time));
      });
    }
  }

  function updateCurrent() {
    var idx = findChapter(video.currentTime);
    if (idx === currentIdx) return;
    currentIdx = idx;
    if (chapterIndicator) {
      var textEl = chapterIndicator.querySelector('.current-chapter-text');
      if (textEl) textEl.textContent = idx >= 0 ? chapters[idx].title : '';
    }
    var prev = chapterMenu.querySelector('.chapter-menu-item.active');
    if (prev) prev.classList.remove('active');
    if (idx >= 0) {
      var el = chapterMenu.querySelector('.chapter-menu-item[data-idx="' + idx + '"]');
      if (el) el.classList.add('active');
    }
  }

  var chaptersPromise;
  var retryTimer;
  function loadChapters(retry = false) {
    if (chaptersPromise) return chaptersPromise;
    if (signal.aborted) return;
    if (retryTimer) clearPlayerTimeout(retryTimer);
    chaptersPromise = withPlayerRequestDeadline(async function (requestSignal) {
      const response = await fetch('/api/stream/' + videoId + '/chapters?token=' + getStreamToken(), { signal: requestSignal });
      if (response.status >= 500) throw new Error('Chapter lookup temporarily unavailable');
      return response.ok ? response.json() : [];
    }, 12000, 'Chapter lookup timed out')
      .then(function (data) {
        if (signal.aborted || !Array.isArray(data) || !data.length) return;
        chapters = data;
        currentIdx = null;
        setPlayerGlobal('_chapterList', data);
        timeline.setChapters(chapters);
        if (!chapterIndicator) {
          renderIndicator();
          listen(video, 'timeupdate', updateCurrent);
        }
        renderChapterList();
        linkifyDescriptionTimestamps();
        updateCurrent();
      })
      .catch(function () {
        if (!signal.aborted && !retry && !chapters.length) {
          retryTimer = setPlayerTimeout(() => loadChapters(true), 2000);
        }
      })
      .finally(function () { chaptersPromise = null; });
    return chaptersPromise;
  }
  setPlayerGlobal('_loadChapters', loadChapters);
  return loadChapters;
}
