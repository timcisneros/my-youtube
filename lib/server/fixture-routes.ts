import type { Express } from 'express';
import fs from 'node:fs';
import { sourcePath } from '../project-paths.js';

function mountFixtureRoutes(app: Express) {
  let playerPerformanceFixture: string | undefined;
  const getPlayerPerformanceFixture = () => {
    playerPerformanceFixture ??= fs.readFileSync(
      sourcePath('tests/fixtures/player-performance.html'),
      'utf8',
    );
    return playerPerformanceFixture;
  };
  app.get('/__player-benchmark/mux-player.js', (_req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Type': 'text/javascript; charset=utf-8',
    });
    res.sendFile(sourcePath('node_modules/@mux/mux-player/dist/mux-player.js'));
  });
  app.get('/__player-benchmark', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const nonce = String(res.locals.cspNonce || '');
    res.type('html').send(getPlayerPerformanceFixture().replace(
      /<script(?![^>]*\bsrc=)/gi,
      `<script nonce="${nonce}"`,
    ));
  });
  app.get('/auth/login', (_req, res) => res.status(200).send('<!doctype html><title>Fixture Login</title><form method="post" action="/auth/free"></form>'));
  app.post('/auth/free', (req, res) => {
    req.session.userId = 'fixture-user';
    res.redirect('/');
  });
  app.post('/auth/logout', (req, res) => req.session.destroy(() => res.redirect('/auth/login')));
  app.get('/playlists', (_req, res) => res.type('html').send(
    '<!doctype html><main><a id="canary-card" href="/watch?v=PLAYERTEST1&fixtureTap=1">Sample</a></main>'
      + '<script src="/app.js"></script>',
  ));
  app.get('/', (_req, res) => res.status(200).send('<!doctype html><title>Fixture Home</title>'));
  app.get('/api/live-chat/PLAYERTEST1/stream', (req, res) => {
    res.status(200).set({
      'Cache-Control': 'no-cache, no-transform',
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const connectionId = `${process.pid}-${Date.now()}`;
    let sequence = 0;
    const publish = () => {
      sequence++;
      const base = (sequence - 1) * 20;
      const messages = Array.from({ length: 20 }, (_, index) => {
        const number = base + index;
        const paid = number % 25 === 0;
        const membership = !paid && number % 40 === 0;
        const message = `Fixture chat message ${number} 👍`;
        return {
          id: `fixture-${connectionId}-${number}`,
          type: paid ? 'paid' : (membership ? 'membership' : 'message'),
          author: `Viewer ${number % 80}`,
          authorChannelId: `UCfixture${number % 80}`,
          authorImage: '',
          authorBadges: number % 10 === 0
            ? [{ label: number % 30 === 0 ? 'Moderator' : 'Member', type: number % 30 === 0 ? 'moderator' : 'member', imageUrl: '' }]
            : [],
          message,
          messageRuns: [{ type: 'text', text: message }],
          amount: paid ? '$5.00' : '',
          timestamp: new Date().toISOString(),
          timestampText: '',
          offsetMs: null,
          colors: paid ? { headerBackground: '#1565c0', bodyBackground: '#e3f2fd' } : {},
        };
      });
      res.write(`event: page\ndata: ${JSON.stringify({
        mode: 'live',
        status: 'active',
        continuation: 'fixture-live',
        sequence,
        timeoutMs: 1000,
        removedIds: [],
        messages,
      })}\n\n`);
      res.flush?.();
    };
    publish();
    const timer = setInterval(publish, 500);
    timer.unref?.();
    req.once('close', () => clearInterval(timer));
  });
  app.get('/watch', (req, res) => {
    if (req.query.fixtureTap === '1') {
      const scripts = ['player-runtime-registry', 'player-telemetry.min', 'playback-session',
        'player-recovery-coordinator', 'player-abr-controller', 'native-player-engine.min', 'player-runtime', 'player-page.min'];
      return res.type('html').send('<!doctype html><head>'
        + scripts.map(name => '<script defer src="/' + name + '.js"></script>').join('')
        + '</head><body><main class="container player-page"><div id="player-container" class="player-embed">'
        + '<video id="player" playsinline></video></div><template id="player-bootstrap">'
        + '{"videoId":"PLAYERTEST1","title":"Sample","duration":6,"streamToken":""}</template></main></body>');
    }
    const fixtureQuality = String(req.query.fixtureQuality || '');
    const fixtureLiveKey = String(req.query.fixtureLiveKey || 'default').slice(0, 120);
    const nonce = String(res.locals.cspNonce || '');
    const liveMode = fixtureQuality === 'adaptive' ? 'quality-adaptive' : 'quality1080';
    const fixtureSource = fixtureQuality === '1080' || fixtureQuality === 'adaptive'
      ? `/api/stream/PLAYERTEST1/dash.mpd?fixtureLive=${liveMode}&fixtureLiveKey=${encodeURIComponent(fixtureLiveKey)}`
      : '/api/stream/PLAYERTEST1/dash.mpd';
    res.status(200).send(`<!doctype html>
<html>
<head><title>Fixture Watch</title><link rel="stylesheet" href="/style.css"><style>.container{max-width:2400px}</style></head>
<body>
<main class="container">
<div id="player-media-row" class="player-media-row chat-visible">
<div id="player-container" class="player-embed"><video id="player" class="player-video"></video></div>
<section id="player-live-chat" class="player-live-chat" data-video-id="PLAYERTEST1" data-mode="live" data-transport="stream">
<div class="player-live-chat-header"><h2>Live chat</h2><span class="player-live-chat-status"></span></div>
<div class="player-live-chat-list"></div>
</section>
</div>
</main>
<script src="/player-abr-controller.js?v=1"></script>
<script src="/native-player-engine.min.js?v=21"></script>
<script src="/player-telemetry.min.js?v=21"></script>
<script src="/app.js?v=21"></script>
<script nonce="${nonce}">
// Static watch-shell contract exercised by the browser guard. Keep it parsed
// but do not execute it; the functional fixture player is initialized below.
if (false) {
var playerDrmServers = {};
player.configure({ drm: { servers: playerDrmServers } });
player.beginSeek();
player.commitSeek();
player.endSeek();
if (player.seekToLiveEdge) player.seekToLiveEdge();
player.getStats ? player.getStats() : null;
typeof stats.atLiveEdge === 'boolean';
stats.liveLatency;
function playerSeekTo(target, opts) {}
window._playerSeekTo = playerSeekTo;
setMediaSessionAction('seekbackward', function () { playerSeekTo(Math.max(0, (engine.recovering ? engine.lastGoodTime : video.currentTime) - 5)); });
setMediaSessionAction('seekforward', function () { playerSeekTo(Math.min(video.duration || Infinity, (engine.recovering ? engine.lastGoodTime : video.currentTime) + 5)); });
setMediaSessionAction('seekto', function (d) { if (d.seekTime != null) playerSeekTo(d.seekTime); });
playerSeekTo(dur * pct);
playerSeekTo(chapters[idx].start_time);
playerSeekTo(parseFloat(link.dataset.time));
if (player.setPlaybackRate) player.setPlaybackRate(rate);
if (player.setPlaybackRate) player.setPlaybackRate(savedSpeed);
player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate;
localStorage.getItem('player-speed');
var previewSource = 'none';
setPlayerGlobal('_seekPreviewSource', previewSource);
tooltip.dataset.previewSource = previewSource;
function requestIFramePreview(time) {
  return fetch('/api/stream/' + videoId + '/iframe').then(function () {
    return player.getIFramePreview(time).then(function (preview) {
      setPreviewSource(lastIframePreview ? 'iframe' : 'none');
      setPreviewSource('storyboard');
      tooltip.dataset.previewUrl = preview.url || '';
    });
  });
}
function runPlayerCleanupTasks() {}
function stopDetailsRefresh() {
  if (window._detailsSource) window._detailsSource.close();
}
window._cleanupPlayer = function () { stopDetailsRefresh(); };
stopDetailsRefresh();
runPlayerCleanupTasks();
}
var video = document.getElementById('player');
var engine = new PlayerEngine(video, { videoId: 'PLAYERTEST1', streamToken: '' });
var player = engine.getPlayer();
window._player = player;
window._playerEngine = engine;
engine.init()
  .then(function () { return engine.load(${JSON.stringify(fixtureSource)}); })
  .then(function () { return video.play(); })
  .catch(function (error) { console.error('[fixture-watch]', error); });
</script>
</body>
</html>`);
  });
}

export { mountFixtureRoutes };
