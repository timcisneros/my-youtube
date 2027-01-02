"""Production entry point for the pinned yt-dlp package."""

import contextlib
import json
import os
import re
import select
import shutil
import subprocess
import urllib.parse
from pathlib import Path
import sys
import time

import yt_dlp
from yt_dlp.version import __version__
from yt_dlp.extractor.youtube import YoutubeIE
from yt_dlp.utils import NO_DEFAULT


# Only the public player program is reusable. yt-dlp still gets a new cookie
# snapshot and resolves the individual video's formats on every invocation.
MAX_PLAYERS = 3
MAX_BYTES = 24 * 1024 * 1024
MAX_AGE = 7 * 24 * 3600


def prune_players(directory, section):
    """Bound the disk cache which the upstream library leaves off by default."""
    now = time.time()
    files = []
    for path in directory.glob('my-youtube-player-*/player,3A*.json'):
        try:
            stat = path.stat()
            files.append((stat.st_mtime, stat.st_size, path))
        except OSError:
            continue
    count = size = 0
    for modified, length, path in sorted(files, reverse=True):
        if (count < MAX_PLAYERS and size + length <= MAX_BYTES
                and now - modified <= MAX_AGE and path.parent.name == section):
            count += 1
            size += length
        else:
            path.unlink(missing_ok=True)


def configure_player_cache():
    # This private switch belongs to the pinned Docker dependency. Fall back to
    # its stock behavior on upgrades where this cache is unavailable.
    try:
        from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
    except ImportError:
        return None
    if not hasattr(EJSBaseJCP, '_ENABLE_PREPROCESSED_PLAYER_CACHE'):
        return None
    directory = Path(os.environ.get('XDG_CACHE_HOME') or Path.home() / '.cache') / 'yt-dlp'
    section = f'my-youtube-player-{__version__}'
    try:
        prune_players(directory, section)
    except OSError:
        return None
    EJSBaseJCP._CACHE_SECTION = section
    EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
    return directory, section


def playback():
    # Use the same CLI parser and output as -j. Drop unneeded translations
    # before encoding JSON and sending it through the subprocess pipe.
    options = yt_dlp.parse_options()
    cache = configure_player_cache() if options.ydl_opts.get('cachedir') is None else None
    try:
        with yt_dlp.YoutubeDL(options.ydl_opts) as ydl:
            ydl.add_info_extractor(PlaybackIE())
            ydl.add_post_processor(CompactCaptions(), when='pre_process')
            return ydl.download(options.urls)
    except yt_dlp.utils.DownloadError:
        # yt-dlp already emitted the diagnostic consumed by ytdlp-extract.ts.
        return 1
    finally:
        if cache:
            try:
                prune_players(*cache)
            except OSError:
                pass


class PlaybackIE(YoutubeIE):
    """Avoid building thousands of translated caption URLs just to discard them."""

    @classmethod
    def ie_key(cls):
        return YoutubeIE.ie_key()

    def _extract_player_responses(self, *args, **kwargs):
        result = super()._extract_player_responses(*args, **kwargs)
        # The list of possible translations may be in a different response
        # from the tracks. Preserve every original language across responses.
        lists = [(response.get('captions') or {}).get('playerCaptionsTracklistRenderer') or {}
                 for response in result[0] if isinstance(response, dict)]
        keep = {'en'}
        for captions in lists:
            for track in captions.get('captionTracks') or []:
                if isinstance(track, dict) and track.get('languageCode'):
                    keep.add(track['languageCode'])
        for captions in lists:
            languages = captions.get('translationLanguages')
            if isinstance(languages, list):
                captions['translationLanguages'] = [
                    item for item in languages if isinstance(item, dict) and item.get('languageCode') in keep]
        return result


class CompactCaptions(yt_dlp.postprocessor.PostProcessor):
    def run(self, info):
        tracks = info.get('automatic_captions')
        if tracks:
            # Match compactSubtitleMap in lib/extraction-result.ts.
            keep = [key for key in tracks if key.endswith('-orig')]
            if 'en' in tracks:
                keep.append('en')
            if not keep:
                keep.append(next(iter(tracks)))
            info['automatic_captions'] = {key: tracks[key] for key in keep[:3]}
        return [], info


def media_key(itag, length):
    if not str(itag).isdecimal() or not str(length).isdecimal():
        return None
    return str(itag), str(length)


def capture_ranges(streams):
    """Do not confuse dubbed/DRC tracks that share an itag."""
    ranges = {}
    for stream in streams:
        key = media_key(stream.get('itag'), stream.get('contentLength'))
        init, index = stream.get('initRange') or {}, stream.get('indexRange') or {}
        if not key or not init or not index:
            continue
        layout = (f"{init.get('start')}-{init.get('end')}", f"{index.get('start')}-{index.get('end')}")
        ranges[key] = layout if ranges.get(key, layout) == layout else None
    return ranges


PUBLIC_SCRIPT = re.compile(r'https://www[.]youtube[.]com/s/player/[a-zA-Z0-9_-]+/[a-zA-Z0-9_./-]+[.]js')


def startup_tracks(adaptive):
    # Match the audio preference in selectStartupProbeFormats. YouTube can
    # return dozens of alternate dubbed soundtracks for one short clip.
    # Keep original/default audio when explicitly tagged. If the choice is
    # ambiguous, pass all MP4 tracks through to the usual language selector.
    tracks = [stream for stream in adaptive if '/mp4' in stream.get('mimeType', '')]
    audio = [s for s in tracks if s['mimeType'].startswith('audio/')]
    preferred = {id(s) for s in audio if (s.get('audioTrack') or {}).get('audioIsDefault')
                 or 'original' in (s.get('audioTrack') or {}).get('displayName', '').lower()}
    if preferred:
        tracks = [s for s in tracks if not s['mimeType'].startswith('audio/')
                  or not s.get('audioTrack') or id(s) in preferred]
    return tracks


class PlaybackRuntime:
    """Keep one compiled JS program in a separate permission-limited process."""

    def __init__(self):
        self.process = self.player = self.cache_entry = None
        self.scripts = {}
        self.script_hint = None
        self.node_version = None

    def reuse_node_version(self, ydl):
        # The pinned library probes node --version on every fresh downloader.
        # Cache just the executable description. Keep the downloader, providers,
        # cookie jar and all interpreter contexts local to the request.
        node = getattr(ydl, '_js_runtimes', {}).get('node')
        if not node:
            return
        path = shutil.which(getattr(node, '_path', None) or 'node')
        if not path:
            return
        try:
            stat = os.stat(path)
        except OSError:
            return
        key = (path, stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size)
        if self.node_version and self.node_version[0] == key:
            node.__dict__['info'] = self.node_version[1]
        elif node.info and shutil.which(node.info.path) == path:
            self.node_version = key, node.info

    def reuse_player(self, ydl, cache):
        # Avoid re-reading several MB of JSON on a small host. Observe expiry,
        # eviction and atomic replacements, and leave all other cache keys alone.
        if not cache:
            return
        directory, section = cache
        load = ydl.cache.load

        def read(group, key, *args, **kwargs):
            if group != section or not key.startswith('player:') or args or kwargs:
                return load(group, key, *args, **kwargs)
            name = urllib.parse.quote(key, safe='').replace('%', ',') + '.json'
            try:
                stamp = (directory / section / name).stat()
            except OSError:
                return load(group, key)
            identity = (key, stamp.st_ino, stamp.st_mtime_ns, stamp.st_size)
            if self.player and self.cache_entry == identity:
                return self.player
            value = load(group, key)
            if value and value == self.player:
                self.cache_entry = identity
            return value

        ydl.cache.load = read

    def stop_process(self):
        if self.process:
            self.process.kill()
            self.process.wait()
            self.process.stdin.close()
            self.process.stdout.close()
        self.process = self.player = self.cache_entry = None

    def close(self):
        self.stop_process()
        self.scripts.clear()
        self.script_hint = None

    def call(self, provider, construct, player, requests):
        # The pinned package emits a self-contained script with one request
        # array. Keep its library, program and input serialization intact.
        # Pass per-video JSON as data in a new context on each invocation.
        empty = construct('', True, [])
        marker = '"requests": []'
        if empty.count(marker) != 1:
            raise ValueError('unsupported runtime template')
        prefix, suffix = empty.split(marker)
        prefix += '"requests": '
        message = construct('', True, requests)
        if not message.startswith(prefix) or not message.endswith(suffix) or not suffix:
            raise ValueError('unsupported runtime input')
        payload = message[len(prefix):-len(suffix)]
        source = None
        if self.player != player or not self.process or self.process.poll() is not None:
            # Starting a new runtime used to discard the public script and
            # config URL just loaded for it, forcing another network lookup.
            self.stop_process()
            script = construct(player, True, [])
            if script.count(marker) != 1:
                raise ValueError('unsupported player template')
            source = script.replace(marker, '"requests": JSON.parse(__input)')
            driver = Path(__file__).with_name('playback-runtime.cjs').read_text()
            self.process = subprocess.Popen(
                [shutil.which(provider.runtime_info.path), '--experimental-permission', '--no-warnings=ExperimentalWarning',
                 '--max-old-space-size=96', '-e', driver],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env={})
            self.player = player
        print(json.dumps({'source': source, 'input': payload}), file=self.process.stdin, flush=True)
        result = json.loads(self.process.stdout.readline(2 * 1024 * 1024))
        if not isinstance(result, str):
            raise ValueError('unavailable runtime')
        return result

    def attach(self, provider, ydl):
        construct, run = provider._construct_stdin, provider._run_js_runtime

        def prepare(player, preprocessed, requests):
            if not preprocessed:
                return construct(player, preprocessed, requests)
            return player, requests

        def execute(data):
            with stage(ydl, 'runtime'):
                return run_data(data)

        def run_data(data):
            if isinstance(data, str):
                return run(data)
            try:
                return self.call(provider, construct, *data)
            except Exception:
                self.close()
                return run(construct(data[0], True, data[1]))

        provider._construct_stdin = prepare
        provider._run_js_runtime = execute

    def warm(self, opts):
        cache = configure_player_cache()
        # Use one disposable downloader for both executable discovery and
        # public player compilation. Request-specific jars are created later.
        with PlaybackDL(dict(opts), auto_init=False) as ydl:
            self.reuse_node_version(ydl)
            if not cache:
                return
            directory, section = cache
            latest = max((directory / section).glob('player,3A*.json'), key=lambda p: p.stat().st_mtime, default=None)
            if not latest:
                return
            ie = PlaybackIE()
            ydl.add_info_extractor(ie)
            ie.initialize()
            provider = node_provider(ie)
            key = urllib.parse.unquote(latest.stem.replace(',', '%'))
            stamp = latest.stat()
            player = ydl.cache.load(section, key)
            if provider and player:
                self.call(provider, provider._construct_stdin, player, [])
                self.cache_entry = (key, stamp.st_ino, stamp.st_mtime_ns, stamp.st_size)
                # Warm the matching public asset before the first watch
                # request. No account cookies or video IDs are needed.
                url = key.removeprefix('player:')
                if PUBLIC_SCRIPT.fullmatch(url) and '..' not in url:
                    code = ie._load_player(None, url, fatal=False)
                    if code and len(code) <= 8 * 1024 * 1024:
                        self.scripts = {url: code}


def node_provider(ie):
    from yt_dlp.extractor.youtube.jsc._builtin.node import NodeJCP
    return next((p for p in ie._jsc_director.providers.values()
                 if isinstance(p, NodeJCP) and p.is_available() and p.runtime_info.version_tuple[0] == 22), None)


runtime = PlaybackRuntime()


class PlaybackDL(yt_dlp.YoutubeDL):
    """The worker lists tracks. Only the Node media proxy downloads them."""

    def _forceprint(self, key, info_dict):
        # Even a quiet listing renders command-line tables at every stage
        # in the pinned package. Our pipe writes its own JSON and has no
        # output templates. Leave the interactive CLI untouched.
        return info_dict

    def _calc_headers(self, info_dict, load_cookies=False):
        # Skip building per-format download headers and serialized cookies
        # that the proxy discards. Extractor requests use the ordinary jar.
        return {}


def media_origin(url):
    if isinstance(url, str):
        match = re.match(r'^https://((?:[a-zA-Z0-9-]+[.])+googlevideo[.]com)/', url)
        if match and len(match[1]) <= 253:
            return 'https://' + match[1].lower()


def media_origins(video_id, responses):
    """At most two verified VOD origins. Never transmit a media path here."""
    hosts = {}
    for response in responses:
        if (not isinstance(response, dict) or (response.get('videoDetails') or {}).get('videoId') != video_id
                or (response.get('playabilityStatus') or {}).get('status') != 'OK'):
            continue
        for fmt in (response.get('streamingData') or {}).get('adaptiveFormats') or []:
            if not isinstance(fmt, dict):
                continue
            mime = str(fmt.get('mimeType') or '')
            kind = 'video' if mime.startswith('video/mp4') and 'avc1' in mime else (
                'audio' if mime.startswith('audio/mp4') and 'mp4a' in mime else None)
            if not kind or kind in hosts or fmt.get('drmFamilies') or fmt.get('licenseInfos'):
                continue
            origin = media_origin(fmt.get('url'))
            if origin:
                hosts[kind] = origin
            if len(hosts) == 2:
                break
    return list(dict.fromkeys(hosts.values()))


def track_hint(video_id, formats, ranges, media=None, *, partial=False, reasons=None):
    # The web process applies its normal ladder and language selection. Give
    # it only eligible probes. A complete selection may also describe
    # future video qualities, with their availability timestamps intact.
    tracks = []
    if reasons is None:
        reasons = set()
    ids = set()
    now = time.time()
    video = audio = False
    for fmt in formats:
        # A provisional hint may omit ineligible tracks. An authoritative
        # startup list must preserve the entire compatible selection.
        ident = fmt.get('format_id')
        if not isinstance(ident, str) or ident in ids or not re.fullmatch(r'[0-9]+(?:-[a-zA-Z0-9_-]+)?', ident):
            media = None
            reasons.add('identity')
        ids.add(ident)
        deferred = (fmt.get('available_at') or 0) > now
        later_video = (media and not partial and deferred and fmt.get('available_at') <= now + 15
                       and fmt.get('ext') == 'mp4' and fmt.get('acodec') == 'none'
                       and (fmt.get('vcodec') or '').startswith('avc1'))
        if (fmt.get('has_drm') or fmt.get('protocol') not in (None, 'https')
                or not (fmt.get('url') or '').startswith('https://')
                or (deferred and not later_video)):
            media = None
            reasons.add('protected' if fmt.get('has_drm') else
                        'deferred' if (fmt.get('available_at') or 0) > now else 'transport')
            continue
        is_video = (fmt.get('ext') == 'mp4' and fmt.get('acodec') == 'none'
                    and (fmt.get('vcodec') or '').startswith('avc1'))
        is_audio = (fmt.get('ext') == 'm4a' and fmt.get('vcodec') == 'none'
                    and (fmt.get('acodec') or '').startswith('mp4a'))
        if not (is_video or is_audio):
            continue
        key = media_key(str(fmt.get('format_id')).split('-')[0], fmt.get('filesize'))
        if not ranges.get(key):
            media = None
            reasons.add('index')
            if not partial:
                continue
        video |= is_video and not deferred
        audio |= is_audio
        track = {k: fmt[k] for k in ('url', 'format_id', 'ext', 'width', 'height', 'tbr', 'asr', 'vcodec',
                                      'acodec', 'format_note', 'language', 'audio_channels', 'fps',
                                      'dynamic_range', 'language_preference') if k in fmt}
        track['protocol'] = 'https'
        if deferred:
            track['available_at'] = fmt['available_at']
        if ranges.get(key):
            track['init_range'], track['index_range'] = ranges[key]
        tracks.append(track)
        if len(tracks) > 32:
            reasons.add('limit')
            return None
    if partial and len(tracks) == 1:
        line = json.dumps(['partial', video_id, tracks], separators=(',', ':'))
        return line if len(line) < 96 * 1024 else None
    if video and audio:
        frame = ['tracks', video_id, tracks]
        # A later subtitle can supply the audio language. Only commit a
        # single-language selection with no bitrate or height ties.
        heights = [f.get('height') for f in tracks if f['ext'] == 'mp4']
        audio_tracks = [f for f in tracks if f['ext'] == 'm4a']
        if (media and len({f.get('language') for f in audio_tracks}) == 1
                and len({f.get('tbr') for f in audio_tracks}) == len(audio_tracks)
                and len(set(heights)) == len(heights)
                and all(heights) and all(f.get('tbr') for f in tracks)):
            frame.append(media)
        elif media:
            reasons.add('ambiguous')
        if len(frame) == 3:
            # A provisional list carries no future probe permissions.
            frame[2] = [track for track in tracks if 'available_at' not in track]
        line = json.dumps(frame, separators=(',', ':'))
        if len(line) < 96 * 1024:
            return line
        reasons.add('limit')
    elif not partial:
        if not video:
            reasons.add('no_video')
        if not audio:
            reasons.add('no_audio')


class WorkerIE(PlaybackIE):
    # The app only keeps signed WebVTT URLs. Skip building five other
    # representations of each track during the time-critical request.
    _SUBTITLE_FORMATS = ('vtt',)

    def _configuration_arg(self, key, default=NO_DEFAULT, *, ie_key=None, casesense=False):
        # The pinned extractor reads the same plain CLI dictionary throughout
        # initial player lookup and once per format. Avoid generic recursive
        # traversal for this shape. Keep fresh lists and caller defaults.
        args = getattr(self._downloader, 'params', {}).get('extractor_args')
        if isinstance(args, dict) and (ie_key is None or isinstance(ie_key, str)):
            values = args.get((ie_key or self.ie_key()).lower(), {})
            if isinstance(values, dict):
                value = values.get(key)
                if value is None:
                    return [] if default is NO_DEFAULT else default
                if isinstance(value, (list, tuple)):
                    return list(value) if casesense else [x.lower() for x in value]
        return super()._configuration_arg(key, default, ie_key=ie_key, casesense=casesense)

    def _extract_player_response(self, *args, **kwargs):
        with stage(self._downloader, 'player'):
            return super()._extract_player_response(*args, **kwargs)

    def _extract_heatmap(self, data):
        # The player consumes chapters and storyboards, never a heatmap.
        return None

    def _initial_extract(self, *args, **kwargs):
        with stage(self._downloader, 'initial'):
            return super()._initial_extract(*args, **kwargs)

    def _webpage_read_content(self, *args, **kwargs):
        with stage(self._downloader, 'read'):
            return super()._webpage_read_content(*args, **kwargs)

    def _list_formats(self, *args, **kwargs):
        with stage(self._downloader, 'formats'):
            return super()._list_formats(*args, **kwargs)

    def _get_default_ytcfg(self, client='web'):
        # While enumerating direct formats the library repeatedly deep-copies
        # the same client defaults for read-only lookups. Never share mutable
        # defaults with request construction or even another extraction.
        defaults = getattr(self, '_format_defaults', None)
        if defaults is None:
            return super()._get_default_ytcfg(client)
        if client not in defaults:
            defaults[client] = super()._get_default_ytcfg(client)
        return defaults[client]

    def _extract_formats_and_subtitles(self, video_id, player_responses, player_url_map, live_status, duration):
        source = super()._extract_formats_and_subtitles(
            video_id, player_responses, player_url_map, live_status, duration)
        ydl = self._downloader
        if not getattr(ydl, 'send_tracks', None):
            yield from source
            return
        reasons = ydl.hint_reasons = set()
        if not duration or live_status not in ('not_live', 'was_live'):
            reasons.add('duration' if not duration else 'live')
            yield from source
            return

        # The library collects all HTTPS formats before yielding any of
        # them. Connect while it does that work. This frame cannot authorize
        # a media request, even when a track has a future availability time.
        confirmed = any(isinstance(p, dict) and (p.get('videoDetails') or {}).get('videoId') == video_id
                        and (p.get('playabilityStatus') or {}).get('status') == 'OK' for p in player_responses)
        send_origins = confirmed and getattr(ydl, 'send_origins', None)
        if send_origins:
            origins = media_origins(video_id, player_responses)
            if origins:
                send_origins(json.dumps(['origins', video_id, origins]))
                send_origins = None
            else:
                reasons.add('no_origin')

        # The pinned extractor yields a batch of direct formats, then may
        # open optional manifests. Start one eligible track of each kind as
        # it appears, then send the usual selection and finish all metadata.
        direct = []
        offered = set()
        partial = getattr(ydl, 'send_partial', None)

        def offer(complete=False):
            if not direct or not ydl.send_tracks:
                if complete and not direct and ydl.send_tracks:
                    reasons.add('no_direct')
                return
            media = None
            if complete and confirmed:
                media = {'duration': duration, 'live_status': live_status}
            elif complete:
                reasons.add('unconfirmed')
            hint = track_hint(video_id, direct, self.ranges, media, reasons=reasons)
            if hint:
                ydl.send_tracks(hint)
                ydl.send_tracks = None
                direct.clear()
                if not complete:
                    reasons.add('before_io')

        ydl.before_open = offer
        self._format_defaults = {}
        try:
            for item in source:
                if ydl.send_tracks and item.get('url'):
                    direct.append(item)
                    kind = item.get('ext')
                    # Some origins only become known in the completed formats.
                    # A future availability time still prevents a track probe.
                    if (send_origins and not item.get('has_drm') and item.get('protocol') in (None, 'https')
                            and ((kind == 'mp4' and (item.get('vcodec') or '').startswith('avc1'))
                                 or (kind == 'm4a' and (item.get('acodec') or '').startswith('mp4a')))):
                        origin = media_origin(item['url'])
                        if origin:
                            send_origins(json.dumps(['origins', video_id, [origin]]))
                            send_origins = None
                    if partial and kind in ('mp4', 'm4a') and kind not in offered:
                        hint = track_hint(video_id, [item], self.ranges, partial=True)
                        if hint:
                            offered.add(kind)
                            partial(hint)
                yield item
            offer(complete=True)
            # A track can become eligible during enumeration. If the complete
            # batch lacks a pair, recheck just the missing partials once.
            if partial and ydl.send_tracks and len(offered) < 2:
                for item in direct:
                    kind = item.get('ext')
                    if kind not in ('mp4', 'm4a') or kind in offered:
                        continue
                    hint = track_hint(video_id, [item], self.ranges, partial=True)
                    if hint:
                        offered.add(kind)
                        partial(hint)
        finally:
            ydl.before_open = None
            self._format_defaults = None

    def _load_player(self, video_id, player_url, fatal=True):
        # Share only public, versioned player scripts. Each extractor keeps
        # its own request data and independent cookie jar.
        if player_url in runtime.scripts:
            return runtime.scripts[player_url]
        code = super()._load_player(video_id, player_url, fatal=fatal)
        if code and len(code) <= 8 * 1024 * 1024 and PUBLIC_SCRIPT.fullmatch(player_url):
            runtime.scripts = {player_url: code}
        return code

    def _real_initialize(self):
        with stage(self._downloader, 'initialize'):
            super()._real_initialize()
            provider = node_provider(self)
            if provider:
                runtime.attach(provider, self._downloader)

    def _download_ytcfg(self, client, video_id):
        # This client only reads the public script path before discarding
        # its config. Never retain the config itself or any visitor data.
        if client != 'tv_downgraded' or not self._get_default_ytcfg(client).get('DISCARD_FETCHED_CONFIG'):
            return super()._download_ytcfg(client, video_id)
        if runtime.script_hint:
            url, expires = runtime.script_hint
            if time.monotonic() < expires:
                return {'PLAYER_JS_URL': url}
        runtime.script_hint = None
        cfg = super()._download_ytcfg(client, video_id)
        url = self._extract_player_url(cfg, raw=True)
        if url and url.startswith('/s/player/'):
            url = 'https://www.youtube.com' + url
        if url and len(url) < 512 and '..' not in url and PUBLIC_SCRIPT.fullmatch(url):
            runtime.script_hint = url, time.monotonic() + 600
        return cfg


class StartupIE(WorkerIE):
    def _extract_player_responses(self, *args, **kwargs):
        result = super()._extract_player_responses(*args, **kwargs)
        streams = []
        for response in result[0]:
            media = response.get('streamingData') or {}
            adaptive = media.get('adaptiveFormats') or []
            # The DASH startup ladder selects MP4 audio and video only.
            if adaptive:
                media['adaptiveFormats'] = startup_tracks(adaptive)
                streams.extend(media['adaptiveFormats'])
            captions = (response.get('captions') or {}).get('playerCaptionsTracklistRenderer') or {}
            # The compact response retains three automatic languages. Avoid
            # building every translation of every dubbed audio track.
            tracks = captions.get('captionTracks') or []
            manual = [track for track in tracks if track.get('kind') != 'asr']
            automatic = [track for track in tracks if track.get('kind') == 'asr']
            if len(automatic) > 3:
                automatic.sort(key=lambda track: track.get('languageCode') != 'en')
                captions['captionTracks'] = manual + automatic[:3]
            if 'translationLanguages' in captions:
                captions['translationLanguages'] = [
                    item for item in captions['translationLanguages'] if item.get('languageCode') == 'en']
        self.ranges = capture_ranges(streams)
        return result


class RenewalIE(WorkerIE):
    """Keep the standard extractor's full VOD result and its MP4 box ranges."""
    def _search_json(self, start_pattern, string, name, video_id, **kwargs):
        # The standard lookup retains the whole watch page. Read its common
        # embedded objects at their offsets rather than copying everything up
        # to the last closing brace for each one. The pinned decoder also uses
        # raw_decode(strict=False) with ignore_extra for these three lookups.
        patterns = (self._YT_INITIAL_DATA_RE, self._YT_INITIAL_DATA_ALT_RE,
                    self._YT_INITIAL_PLAYER_RESPONSE_RE)
        if (isinstance(string, str) and start_pattern in patterns
                and kwargs.keys() <= {'fatal', 'default'}):
            with stage(self._downloader, 'embedded'):
                match = re.search(rf'(?:{start_pattern})\s*(?={{)', string)
                if match:
                    try:
                        return json.JSONDecoder(strict=False).raw_decode(string, match.end())[0]
                    except ValueError:
                        pass
                elif 'default' in kwargs:
                    return kwargs['default']
        return super()._search_json(start_pattern, string, name, video_id, **kwargs)

    def _extract_player_responses(self, *args, **kwargs):
        result = super()._extract_player_responses(*args, **kwargs)
        self.ranges = capture_ranges(
            stream for response in result[0] if isinstance(response, dict)
            for stream in (response.get('streamingData') or {}).get('adaptiveFormats') or [])
        return result


# Mirror the app's compactFormat projection before walking and encoding the
# standard extractor's larger payload. Preserve every format, including the
# HLS/progressive reserves, dubbed soundtracks and storyboard sheets.
FORMAT_FIELDS = frozenset('''
    format_id itag url manifest_url protocol ext container format format_note
    resolution width height fps aspect_ratio vcodec acodec abr vbr tbr asr
    audio_channels target_duration init_range index_range filesize filesize_approx
    language language_preference quality source_preference preference dynamic_range available_at has_drm
'''.split())


def compact_format(fmt):
    item = {key: value for key, value in fmt.items() if key in FORMAT_FIELDS}
    if fmt.get('protocol') == 'mhtml':
        for key in ('rows', 'columns', 'fragments'):
            if key in fmt:
                item[key] = fmt[key]
    return item


def startup_info(ydl, video_id, renew=False):
    ie = RenewalIE() if renew else StartupIE()
    ydl.add_info_extractor(ie)
    info = ydl.extract_info(video_id, download=False, ie_key=ie.ie_key())
    if (not info or info.get('id') != video_id or not info.get('duration')
            or info.get('live_status') not in ('not_live', 'was_live')):
        return None
    video = audio = False
    for fmt in info.get('formats') or []:
        if fmt.get('protocol') != 'https' or fmt.get('has_drm') or not fmt.get('url'):
            continue
        audio |= fmt.get('ext') == 'm4a' and fmt.get('vcodec') == 'none'
        video |= fmt.get('ext') == 'mp4' and fmt.get('acodec') == 'none'
        key = media_key(fmt['format_id'].split('-')[0], fmt.get('filesize'))
        layout = ie.ranges.get(key)
        if layout:
            fmt['init_range'], fmt['index_range'] = layout
    if not (audio and video):
        return None
    CompactCaptions().run(info)
    # Listing formats avoids building a simulated merged download. Retain
    # its language preference when the extractor didn't supply a language.
    if not info.get('language'):
        audio_tracks = (f for f in info['formats'] if f.get('language') and f.get('vcodec') == 'none')
        preferred = max(audio_tracks, key=lambda f: f.get('language_preference') or 0, default=None)
        if preferred:
            info['language'] = preferred['language']
    # Restrict recursive sanitization to fields consumed by compactExtractionResult.
    fields = ('id', 'title', 'uploader', 'uploader_id', 'uploader_url', 'channel_id', 'channel_url',
              'description', 'duration', 'language', 'live_status', 'is_live', 'was_live', 'upload_date',
              'timestamp', 'release_timestamp', 'view_count', 'concurrent_view_count', 'like_count',
              'channel_follower_count', 'category_id', 'category', 'categories', 'tags', 'keywords',
              'topic_categories', 'topic_ids', 'chapters', 'subtitles', 'automatic_captions', 'formats')
    info = {k: info[k] for k in fields if k in info}
    with stage(ydl, 'compact'):
        info['formats'] = [compact_format(fmt) for fmt in info['formats']]
        return ydl.sanitize_info(info, remove_private_keys=True)


def worker_options(args, renew=False):
    # A rejected VOD needs the same metadata and default client selection as
    # the CLI, without starting another Python process on a one-slot server.
    extractor = 'youtube:formats=incomplete'
    if not renew:
        extractor += ';player_client=tv_downgraded;player_skip=webpage,initial_data'
    opts = yt_dlp.parse_options([
        *args, '--socket-timeout', '4', '--retries', '0', '--extractor-retries', '0',
        '--extractor-args', extractor,
        '--quiet', '--simulate',
    ]).ydl_opts
    # Use the pinned library's listing mode. Keep its validation, unique
    # format IDs, sorting and chapter normalization, skip download planning.
    opts.update(simulate='list_only', format=None)
    return opts


@contextlib.contextmanager
def stage(ydl, name):
    times = getattr(ydl, 'playback_times', None)
    if times is None:
        yield
        return
    before = time.monotonic()
    try:
        yield
    finally:
        times[name] = times.get(name, 0) + time.monotonic() - before


def timed_startup(ydl, video_id, renew):
    # Record only durations. Never return request URLs, headers or identities.
    started, cpu = time.monotonic(), time.process_time()
    opened = 0.0
    original = ydl.urlopen
    times = ydl.playback_times = {}
    send = getattr(ydl, 'send_tracks', None)
    if send:
        def timed_tracks(data):
            times.setdefault('tracks', time.monotonic() - started)
            send(data)
        ydl.send_tracks = timed_tracks

    def timed_open(*args, **kwargs):
        nonlocal opened
        if getattr(ydl, 'before_open', None):
            ydl.before_open()
        before = time.monotonic()
        try:
            return original(*args, **kwargs)
        finally:
            opened += time.monotonic() - before

    ydl.urlopen = timed_open
    try:
        if isinstance(ydl, PlaybackDL):
            runtime.reuse_node_version(ydl)
        info = startup_info(ydl, video_id, renew)
    finally:
        ydl.urlopen = original
        del ydl.playback_times
    if info and info.get('formats'):
        info['_workerProfile'] = {
            **{key: round(value * 1000) for key, value in times.items()},
            'extract': round((time.monotonic() - started) * 1000),
            'open': round(opened * 1000),
            'cpu': round((time.process_time() - cpu) * 1000),
        }
        if send:
            info['_workerProfile']['hintReasons'] = sorted(getattr(ydl, 'hint_reasons', {'not_enumerated'}))
    return info


def serve(args):
    # The web process owns the pipe. Requests share the compiled public
    # program but get a fresh extractor, cookie snapshot and jar.
    opts = worker_options(args)
    renewal_opts = None
    try:
        # A foreground tap may already be in the pipe after a cancellation.
        # Do not block it behind a speculative fetch of yesterday's asset.
        if not select.select([sys.stdin], [], [], 0)[0]:
            runtime.warm(opts)
    except Exception:
        runtime.close()
    output = sys.stdout
    for line in sys.stdin:
        info = cache = None
        try:
            video_id, cookie_file, *mode = json.loads(line)
            hints = mode[-1:] == ['tracks']
            if hints:
                mode.pop()
            if mode and mode != ['renew']:
                raise ValueError('invalid playback mode')
            if not re.fullmatch(r'[a-zA-Z0-9_-]{11}', video_id):
                raise ValueError('invalid video id')
            started = time.monotonic()
            cache = configure_player_cache()
            with contextlib.redirect_stdout(sys.stderr):
                if mode and renewal_opts is None:
                    renewal_opts = worker_options(args, renew=True)
                request_opts = renewal_opts if mode else opts
                with PlaybackDL({**request_opts, 'cookiefile': cookie_file}, auto_init=False) as ydl:
                    if hints:
                        ydl.send_tracks = lambda data: print(data, file=output, flush=True)
                        ydl.send_partial = lambda data: ydl.send_tracks(data)
                        ydl.send_origins = ydl.send_tracks
                    runtime.reuse_player(ydl, cache)
                    setup = round((time.monotonic() - started) * 1000)
                    info = timed_startup(ydl, video_id, bool(mode))
                    if info and '_workerProfile' in info:
                        info['_workerProfile']['setup'] = setup
            encoded = json.dumps(info, separators=(',', ':'))
        except Exception as error:
            # Tell the owner to pause this session before it can repeat a
            # verification challenge in the CLI. Never send the diagnostic.
            challenge = re.search(r"confirm (?:you(?:['’]re| are) )?not a bot|verify (?:that )?you are human", str(error), re.I)
            encoded = '"verification"' if challenge else 'null'
        if encoded in ('null', '"verification"'):
            runtime.script_hint = None
        print(encoded, flush=True)
        info = encoded = None
        if cache:
            with contextlib.suppress(OSError):
                prune_players(*cache)
    runtime.close()


if __name__ == '__main__':
    if os.getenv('MY_YOUTUBE_PLAYBACK_WORKER') == '1':
        serve(sys.argv[1:])
    elif os.getenv('MY_YOUTUBE_PLAYBACK_JSON') != '1':
        yt_dlp.main()
    else:
        sys.exit(playback())
