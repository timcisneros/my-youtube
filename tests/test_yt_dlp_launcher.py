"""Run inside the production image with PYTHONPATH=/opt/yt-dlp. Loopback only."""

import json
import os
import runpy
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

import yt_dlp

launcher = runpy.run_path('/opt/yt-dlp/__main__.py')


class LauncherTests(unittest.TestCase):
    def test_origins_precede_format_work_and_never_include_signed_paths(self):
        from types import SimpleNamespace
        video_id = 'oneVID00001'
        events = []
        response = {'playabilityStatus': {'status': 'OK'}, 'videoDetails': {'videoId': video_id},
                    'streamingData': {'adaptiveFormats': [
                        {'mimeType': 'video/mp4; codecs="avc1"', 'url': 'https://evil.googlevideo.com.invalid/v'},
                        {'mimeType': 'video/mp4; codecs="avc1"', 'url': 'https://locked.googlevideo.com/v',
                         'drmFamilies': ['widevine']},
                        {'mimeType': 'video/mp4; codecs="avc1"', 'url': 'https://v.googlevideo.com/v?private'},
                        {'mimeType': 'audio/mp4; codecs="mp4a"', 'url': 'https://a.googlevideo.com/a?private'},
                    ]}}

        def formats(*args):
            events.append('enumerate')
            yield dict(format_id='137', ext='mp4', vcodec='avc1', acodec='none', filesize=99,
                       available_at=time.time() + 60, url='https://v.googlevideo.com/v?private')
            yield {}

        ydl = SimpleNamespace(send_tracks=events.append, send_partial=events.append,
                              send_origins=lambda data: events.append(json.loads(data)))
        ie = launcher['StartupIE'](ydl)
        ie.ranges = {}
        with patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats):
            list(ie._extract_formats_and_subtitles(video_id, [response], {}, 'not_live', 55))
            self.assertEqual(events, [['origins', video_id, [
                'https://v.googlevideo.com', 'https://a.googlevideo.com']], 'enumerate'])
            self.assertIn('deferred', ydl.hint_reasons)
            self.assertIn('no_audio', ydl.hint_reasons)
            events.clear()
            list(ie._extract_formats_and_subtitles(video_id, [response], {}, 'is_live', 55))
            self.assertEqual(events, ['enumerate'])
            events.clear()
            list(ie._extract_formats_and_subtitles(video_id, [dict(response, streamingData={})], {}, 'not_live', 55))
            self.assertEqual(events, ['enumerate', ['origins', video_id, ['https://v.googlevideo.com']]])
            self.assertIn('no_origin', ydl.hint_reasons)
        self.assertEqual(launcher['media_origins']('another', [response]), [])
        response['playabilityStatus']['status'] = 'ERROR'
        self.assertEqual(launcher['media_origins'](video_id, [response]), [])

    def test_partial_rechecks_availability_at_end_of_enumeration(self):
        from types import SimpleNamespace
        events = []
        def formats(*args):
            yield dict(format_id='137', ext='mp4', vcodec='avc1', acodec='none', filesize=99,
                       available_at=101, url='https://v.googlevideo.com/v')
            self.assertFalse(events)
            clock.return_value = 102
            yield {}

        ydl = SimpleNamespace(send_tracks=events.append, send_partial=lambda line: events.append(json.loads(line)))
        ie = launcher['StartupIE'](ydl)
        ie.ranges = {}
        with patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats), \
                patch.object(time, 'time', return_value=100) as clock:
            list(ie._extract_formats_and_subtitles('oneVID00001', [], {}, 'not_live', 55))
        self.assertEqual([e[0] for e in events], ['partial'])
        self.assertIn('index', ydl.hint_reasons)

    def test_worker_arguments_match_pinned_extractor_and_keep_fresh_lists(self):
        opts = launcher['worker_options'](['--js-runtimes', 'node'])
        with launcher['PlaybackDL'](opts, auto_init=False) as ydl:
            worker = launcher['StartupIE'](ydl)
            stock = launcher['YoutubeIE'](ydl)
            for key in ['formats', 'player_client', 'player_skip', 'absent']:
                for params in [{}, {'casesense': True}, {'ie_key': 'Youtube'}, {'ie_key': 'other'}]:
                    result = worker._configuration_arg(key, **params)
                    self.assertEqual(result, stock._configuration_arg(key, **params))
                    result.append('changed')
                    self.assertEqual(worker._configuration_arg(key, **params), stock._configuration_arg(key, **params))
            default = ['NoChange']
            self.assertIs(worker._configuration_arg('absent', default), default)

    def test_partial_hints_are_independent_bounded_and_never_authoritative(self):
        from types import SimpleNamespace
        events = []
        def send(line):
            events.append(json.loads(line))

        video = dict(format_id='137', url='https://a.googlevideo.com/v', height=1080,
                     filesize=99, ext='mp4', vcodec='avc1', acodec='none', tbr=2500)
        audio = dict(format_id='140', url='https://a.googlevideo.com/a', language='es',
                     filesize=50, ext='m4a', acodec='mp4a', vcodec='none', tbr=128)

        def formats(*args):
            yield dict(audio, available_at=time.time() + 60)
            yield dict(video, has_drm=True)
            self.assertFalse(events)
            yield audio
            self.assertEqual([event[2][0]['format_id'] for event in events], ['140'])
            yield dict(audio, format_id='139')
            yield video
            self.assertEqual([event[2][0]['format_id'] for event in events], ['140', '137'])
            yield {}

        ydl = SimpleNamespace(send_partial=send, send_tracks=send)
        ie = launcher['StartupIE'](ydl)
        ie.ranges = {('137', '99'): ('0-1', '2-3')}
        with patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats):
            result = list(ie._extract_formats_and_subtitles('oneVID00001', [], {}, 'not_live', 55))
        self.assertEqual(len(result), 6)
        self.assertEqual([e[0] for e in events], ['partial', 'partial'])
        self.assertTrue(all(len(e) == 3 for e in events))
        self.assertNotIn('index_range', events[0][2][0])
        self.assertEqual(events[1][2][0]['index_range'], '2-3')

    def test_standard_decodes_each_watch_object_in_place_and_retains_fallback(self):
        with launcher['PlaybackDL']({'quiet': True}, auto_init=False) as ydl:
            ordinary = launcher['YoutubeIE'](ydl)
            worker = launcher['RenewalIE'](ydl)
            data = {'contents': {'title': 'Nested {text} 🎬', 'items': [2, 5]}}
            page = ('ytInitialPlayerResponse = {"id":123}; window["ytInitialData"] = '
                    + json.dumps(data) + '; other = {"tail":true};')
            for text in (page, '<script id="yt-initial-data">' + json.dumps(data) + '</script>'):
                self.assertEqual(ordinary.extract_yt_initial_data('v', text), worker.extract_yt_initial_data('v', text))
                self.assertEqual(worker.extract_yt_initial_data('v', text), data)
            pattern = worker._YT_INITIAL_PLAYER_RESPONSE_RE
            self.assertEqual(worker._search_json(pattern, page, 'player', 'v'), {'id': 123})
            with patch.object(launcher['YoutubeIE'], '_search_json', return_value='fallback'):
                self.assertEqual(worker._search_json(pattern, 'ytInitialPlayerResponse={bad}', 'x', 'v'), 'fallback')
                self.assertEqual(worker._search_json(pattern, page, 'x', 'v', end_pattern=';'), 'fallback')

    def test_reuses_node_description_only_until_the_executable_changes(self):
        from yt_dlp.utils._jsruntime import NodeJsRuntime
        from types import SimpleNamespace
        runtime = launcher['PlaybackRuntime']()
        version = SimpleNamespace(path='node')
        with patch.object(NodeJsRuntime, '_info', return_value=version) as check:
            for _ in range(2):
                node = NodeJsRuntime()
                runtime.reuse_node_version(SimpleNamespace(_js_runtimes={'node': node}))
                self.assertIs(node.info, version)
            self.assertEqual(check.call_count, 1)
            runtime.node_version = ('replaced', version)
            runtime.reuse_node_version(SimpleNamespace(_js_runtimes={'node': NodeJsRuntime()}))
            self.assertEqual(check.call_count, 2)

    def test_complete_selection_precedes_metadata_in_both_modes(self):
        video_id = 'oneVID00001'
        def initial(ie, *args):
            ie.ranges = {('137', '200'): ('0-1', '2-3'), ('140', '100'): ('0-1', '2-4')}
            return None, {}, {'contents': {}}, False, [{'playabilityStatus': {'status': 'OK'}, 'videoDetails': {
                'videoId': video_id, 'title': 'Fixture', 'lengthSeconds': '30', 'isLiveContent': False,
            }}], {}

        def formats(ie, *args):
            self.assertIs(ie._get_default_ytcfg(), ie._get_default_ytcfg())
            yield dict(format_id='137', url='https://a.googlevideo.com/v', width=1920, height=1080,
                       filesize=200, ext='mp4', vcodec='avc1.640028', acodec='none', tbr=2700)
            yield dict(format_id='140', url='https://a.googlevideo.com/a', language='fr', asr=48000,
                       filesize=100, ext='m4a', acodec='mp4a.40.2', vcodec='none', tbr=128)
            yield dict(format_id='251', url='https://a.googlevideo.com/alternate', language='de',
                       ext='webm', acodec='opus', vcodec='none', tbr=160)
            yield {'fr-orig': [{'url': 'https://example.org/fr.vtt', 'ext': 'vtt'}]}

        cls = launcher['WorkerIE']
        for renew in (False, True):
            opts = launcher['worker_options'](['--js-runtimes', 'node'], renew)
            events = []
            with launcher['PlaybackDL'](opts, auto_init=False) as ydl, \
                    patch.object(ydl, 'urlopen', side_effect=AssertionError('unexpected network')), \
                    patch.object(cls, '_initial_extract', initial), \
                    patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats), \
                    patch.object(cls, '_extract_chapters_from_json', side_effect=lambda *_:
                                 events.append('chapters') or [{'start_time': 0, 'title': 'Start'}]):
                ydl.send_tracks = lambda data: events.append(json.loads(data))
                info = launcher['timed_startup'](ydl, video_id, renew)
            frame, stage = events
            self.assertEqual(stage, 'chapters')
            self.assertEqual(frame[3], {'duration': 30, 'live_status': 'not_live'})
            self.assertEqual(frame[2][0]['width'], 1920)
            self.assertEqual(frame[2][1]['asr'], 48000)
            final = {f['format_id']: f for f in info['formats']}
            for track in frame[2]:
                for key in ('url', 'protocol', 'init_range', 'index_range', 'tbr'):
                    self.assertEqual(track[key], final[track['format_id']][key])
            self.assertEqual(final['251']['language'], 'de')
            self.assertIn('fr-orig', info['automatic_captions'])
            self.assertEqual(info['chapters'][0]['title'], 'Start')
            profile = info['_workerProfile']
            self.assertTrue({'tracks', 'formats', 'initialize', 'compact'} <= profile.keys())
            self.assertLessEqual(profile['tracks'], profile['extract'])

    def test_ambiguous_audio_or_format_ids_only_offer_speculative_probes(self):
        v = dict(ext='mp4', format_id='137', vcodec='avc1', acodec='none', height=1080,
                 tbr=2000, filesize=99, url='https://a.googlevideo.com/video')
        a = dict(ext='m4a', format_id='140', acodec='mp4a', vcodec='none', filesize=50,
                 tbr=128, language='it', url='https://a.googlevideo.com/audio')
        ranges = {('137', '99'): ('0-1', '2-3'), ('140', '50'): ('0-1', '2-4')}
        for extra in [v, dict(v, has_drm=True), dict(v, filesize=200, format_id='138'),
                      dict(a, language='de', format_id='140-alt', tbr=100),
                      dict(a, available_at=time.time() + 60, format_id='140-new')]:
            frame = launcher['track_hint']('v', [v, a, extra], ranges, {'duration': 45, 'live_status': 'not_live'})
            self.assertEqual(len(json.loads(frame)), 3)

    def test_complete_ready_pair_preserves_deferred_optional_video_without_authorizing_a_partial(self):
        v = dict(ext='mp4', format_id='137', vcodec='avc1', acodec='none', height=1080,
                 tbr=2000, filesize=99, url='https://a.googlevideo.com/video')
        a = dict(ext='m4a', format_id='140', acodec='mp4a', vcodec='none', filesize=50,
                 tbr=128, language='it', url='https://a.googlevideo.com/audio')
        later = dict(v, height=720, format_id='136', available_at=time.time() + 9)
        ranges = {(key, size): ('0-1', '2-3') for key, size in [('137', '99'), ('136', '99'), ('140', '50')]}
        media = {'duration': 45, 'live_status': 'not_live'}
        hint = launcher['track_hint']
        frame = json.loads(hint('v', [v, a, later], ranges, media))
        self.assertEqual(frame[3], media)
        self.assertEqual(frame[2][-1]['available_at'], later['available_at'])
        self.assertIsNone(hint('v', [later], ranges, partial=True))
        self.assertIsNone(hint('v', [later, a], ranges, media))
        self.assertEqual(len(json.loads(hint('v', [v, a, later], ranges))[2]), 2)

    def test_media_projection_keeps_storyboards_and_fallbacks(self):
        project = launcher['compact_format']
        storyboard = dict(protocol='mhtml', rows=4, columns=6, fragments=[{'url': 'sheet', 'duration': 5}])
        self.assertEqual(project(storyboard), storyboard)
        hls = dict(protocol='m3u8_native', language='es', manifest_url='master', url='playlist',
                   fps=60, dynamic_range='HDR', audio_channels=6)
        self.assertEqual(project(dict(hls, http_headers={}, cookies='private', fragments=[{}])), hls)

    def test_connection_pool_is_local_to_one_lookup(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread
        clients = []

        class Echo(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_GET(self):
                clients.append(self.client_address)
                self.send_response(200)
                self.send_header('Content-Length', '2')
                self.end_headers()
                self.wfile.write(b'ok')

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(('127.0.0.1', 0), Echo) as server:
            thread = Thread(target=server.serve_forever, args=(0.02,), daemon=True)
            thread.start()
            try:
                for renew in (False, True):
                    opts = launcher['worker_options'](['--proxy', '', '--js-runtimes', 'node'], renew)
                    with launcher['PlaybackDL'](opts, auto_init=False) as ydl:
                        for _ in range(2):
                            with ydl.urlopen(f'http://127.0.0.1:{server.server_port}/') as response:
                                self.assertEqual(response.read(), b'ok')
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(clients[0], clients[1])
        self.assertEqual(clients[2], clients[3])
        self.assertNotEqual(clients[0], clients[2])

    def test_listing_emits_only_eligible_tracks_before_processing_metadata(self):
        # Exercise the pinned extractor's VOD parsing and normalization with
        # local inputs. Nothing in this fixture should ever open a socket.
        video_id = 'oneVID00001'
        def initial(ie, *args):
            ie.ranges = {('137', '200'): ('0-1', '2-3'), ('140', '100'): ('0-1', '2-4')}
            return None, {}, {'contents': {}}, False, [{'videoDetails': {
                'videoId': video_id, 'title': 'Fixture', 'lengthSeconds': '30', 'isLiveContent': False,
                'shortDescription': '0:00 Start\n0:15 Finish',
            }}], {}

        def formats(*args):
            yield {'format_id': '137', 'url': 'https://a.googlevideo.com/video', 'height': 1080,
                   'filesize': 200, 'ext': 'mp4', 'vcodec': 'avc1', 'acodec': 'none'}
            yield {'format_id': '140', 'url': 'https://a.googlevideo.com/audio', 'language': 'fr',
                   'filesize': 100, 'ext': 'm4a', 'acodec': 'mp4a', 'vcodec': 'none'}
            yield {'format_id': '42', 'url': 'https://a.googlevideo.com/blocked',
                   'ext': 'mp4', 'vcodec': 'avc1', 'acodec': 'none', 'has_drm': True}
            yield {'fr-orig': [{'url': 'https://example.org/fr.vtt', 'ext': 'vtt'}]}

        cls = launcher['WorkerIE']
        for renew in (False, True):
            opts = launcher['worker_options'](['--js-runtimes', 'node'], renew)
            events = []
            with launcher['PlaybackDL'](opts, auto_init=False) as ydl, \
                    patch.object(ydl, 'urlopen', side_effect=AssertionError('unexpected network')), \
                    patch.object(ydl, '_select_formats', side_effect=AssertionError('download selection')), \
                    patch.object(ydl, 'render_formats_table', side_effect=AssertionError('table rendering')), \
                    patch.object(cls, '_initial_extract', initial), \
                    patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats), \
                    patch.object(cls, '_extract_chapters_from_json', side_effect=lambda *_:
                                 events.append('chapters') or [{'start_time': 0, 'title': 'Start'}]):
                ydl.send_tracks = lambda data: events.append(json.loads(data))
                info = launcher['startup_info'](ydl, video_id, renew)
            self.assertEqual(events[0][:2], ['tracks', video_id])
            self.assertEqual(events[1:], ['chapters'])
            self.assertEqual([t['format_id'] for t in events[0][2]], ['137', '140'])
            self.assertEqual(events[0][2][0]['index_range'], '2-3')
            self.assertEqual(info['language'], 'fr')
            self.assertEqual(info['chapters'][0]['end_time'], 30)
            self.assertIn('fr-orig', info['automatic_captions'])
            self.assertEqual({f['format_id'] for f in info['formats']}, {'137', '140'})
            self.assertEqual({f['index_range'] for f in info['formats']}, {'2-3', '2-4'})
            self.assertNotIn('cookies', json.dumps(info))
            self.assertNotIn('http_headers', json.dumps(info))

    def test_hint_precedes_optional_manifest_io_and_skips_live(self):
        from types import SimpleNamespace
        def formats(ie, *args):
            yield dict(ext='mp4', format_id='137', vcodec='avc1', acodec='none', filesize=99,
                       url='https://a.googlevideo.com/video')
            yield dict(ext='m4a', format_id='140', acodec='mp4a', vcodec='none', filesize=50,
                       url='https://a.googlevideo.com/audio')
            ie._downloader.urlopen()
            yield dict(protocol='m3u8_native', url='https://example.org/fallback')
            yield {}

        for status in ('not_live', 'is_live'):
            events = []
            ydl = SimpleNamespace(send_tracks=lambda data: events.append('hint'),
                                  urlopen=lambda: events.append('open'))
            ie = launcher['RenewalIE']()
            ie.set_downloader(ydl)
            ie.ranges = {('137', '99'): ('0-1', '2-3'), ('140', '50'): ('0-1', '2-4')}
            def fake(_, video_id, renew):
                return {'formats': list(ie._extract_formats_and_subtitles(video_id, [], {}, status, 60))}
            with patch.object(launcher['YoutubeIE'], '_extract_formats_and_subtitles', formats), \
                    patch.dict(launcher['timed_startup'].__globals__, startup_info=fake):
                result = launcher['timed_startup'](ydl, 'oneVID00001', True)
            self.assertEqual(events, ['hint', 'open'] if status == 'not_live' else ['open'])
            self.assertEqual(result['formats'][2]['protocol'], 'm3u8_native')
            self.assertIsNone(getattr(ydl, 'before_open', None))

    def test_hint_limits_do_not_change_the_final_result(self):
        v = dict(ext='mp4', format_id='137', vcodec='avc1', acodec='none', filesize=99,
                 url='https://a.googlevideo.com/video')
        a = dict(ext='m4a', format_id='140', acodec='mp4a', vcodec='none', filesize=50,
                 url='https://a.googlevideo.com/audio')
        ranges = {('137', '99'): ('0-1', '2-3'), ('140', '50'): ('0-1', '2-4')}
        hint = launcher['track_hint']
        for invalid in [dict(v, available_at=time.time() + 100), dict(v, has_drm=True),
                        dict(v, filesize=100), dict(v, url='http://example.com'),
                        dict(v, url='https://example.com/' + 'x' * 100000)]:
            self.assertIsNone(hint('v', [invalid, a], ranges))
        self.assertIsNone(hint('v', [v] * 32 + [a], ranges))
        self.assertIsNotNone(hint('v', [v, a], ranges))

    def test_cache_rotation(self):
        with TemporaryDirectory() as root, patch.dict(os.environ, XDG_CACHE_HOME=root):
            directory, section = launcher['configure_player_cache']()
            with yt_dlp.YoutubeDL({'quiet': True}) as ydl:
                for i in range(5):
                    ydl.cache.store(section, f'player:https://example.org/{i}', f'program {i}')
                ydl.cache.store(section, 'unrelated', 'keep')
                ydl.cache.store('my-youtube-player-older', 'player:old', 'old')
                launcher['prune_players'](directory, section)
                files = sorted((directory / section).glob('player*.json'))
                self.assertEqual(len(files), 3)
                self.assertIsNone(ydl.cache.load('my-youtube-player-older', 'player:old'))
                self.assertEqual(ydl.cache.load(section, 'unrelated'), 'keep')
                old = time.time() - 8 * 24 * 3600
                os.utime(files[0], (old, old))
                with files[1].open('wb') as target:
                    target.truncate(25 * 1024 * 1024)
                launcher['prune_players'](directory, section)
                self.assertFalse(files[0].exists())
                self.assertFalse(files[1].exists())
                self.assertTrue(files[2].exists())

    def test_preserves_manual_and_original_languages(self):
        languages = {'translationLanguages': [{'languageCode': key} for key in ('es', 'fr', 'en', 'ja')]}
        originals = {'captionTracks': [{'languageCode': 'ja'}, {'languageCode': 'fr'}]}
        responses = [{'captions': {'playerCaptionsTracklistRenderer': value}}
                     for value in (languages, originals)]
        cls = launcher['PlaybackIE']
        with patch.object(launcher['YoutubeIE'], '_extract_player_responses', return_value=(responses, {})):
            cls()._extract_player_responses()
        self.assertEqual([lang['languageCode'] for lang in languages['translationLanguages']], ['fr', 'en', 'ja'])
        tracks = {key: [{'ext': 'vtt'}] for key in ('de', 'fr-orig', 'ja-orig', 'en', 'es')}
        info = {'subtitles': {'de': [{}]}, 'automatic_captions': tracks, 'formats': [{'format_id': '18'}]}
        _, result = launcher['CompactCaptions']().run(info)
        self.assertEqual(list(result['automatic_captions']), ['fr-orig', 'ja-orig', 'en'])
        self.assertEqual(result['subtitles'], {'de': [{}]})
        self.assertEqual(result['formats'], [{'format_id': '18'}])
        self.assertEqual(launcher['CompactCaptions']().run({}), ([], {}))

    def test_startup_tracks_keep_source_and_default_audio(self):
        track = launcher['startup_tracks']
        video = {'mimeType': 'video/mp4', 'itag': 134}
        original = {'mimeType': 'audio/mp4', 'audioTrack': {'displayName': 'Dutch original'}}
        selected = {'mimeType': 'audio/mp4', 'audioTrack': {'audioIsDefault': True}}
        alt = {'mimeType': 'audio/mp4', 'audioTrack': {'displayName': 'French'}}
        unknown = {'mimeType': 'audio/mp4', 'audioTrack': {'displayName': 'Arabic'}}
        self.assertEqual(track([video, alt, original, selected]), [video, original, selected])
        self.assertEqual(track([video, alt, unknown]), [video, alt, unknown])
        self.assertEqual(track([video, {'mimeType': 'audio/webm'}, {}]), [video])

    def test_warm_is_limited_to_the_public_player_asset(self):
        pattern = launcher['PUBLIC_SCRIPT']
        self.assertTrue(pattern.fullmatch('https://www.youtube.com/s/player/123abc/js/en_US/base.js'))
        for url in ('https://www.youtube.com.example.net/s/player/id/base.js',
                    'https://www.youtube.com/s/player/id/base.js?secret=x',
                    'https://www.youtube.com/watch?v=oneVID00001'):
            self.assertIsNone(pattern.fullmatch(url))

    def test_script_hint_is_public_short_lived_and_client_specific(self):
        runtime = launcher['runtime']
        self.addCleanup(setattr, runtime, 'script_hint', None)
        ie = launcher['StartupIE']()
        self.assertEqual(ie._SUBTITLE_FORMATS, ('vtt',))
        config = {'PLAYER_JS_URL': '/s/player/123abc/js/en_US/base.js', 'visitorData': 'private'}
        with patch.object(launcher['YoutubeIE'], '_download_ytcfg', return_value=config) as download:
            self.assertIs(ie._download_ytcfg('tv_downgraded', 'oneVID00001'), config)
            self.assertEqual(ie._download_ytcfg('tv_downgraded', 'twoVID00002'),
                             {'PLAYER_JS_URL': 'https://www.youtube.com' + config['PLAYER_JS_URL']})
            self.assertEqual(download.call_count, 1)
            self.assertIs(ie._download_ytcfg('web', 'twoVID00002'), config)
            self.assertEqual(download.call_count, 2)
            runtime.script_hint = runtime.script_hint[0], time.monotonic() - 1
            download.return_value = {'PLAYER_JS_URL': '/s/player/abc/base.js?secret=private'}
            ie._download_ytcfg('tv_downgraded', 'twoVID00002')
            self.assertIsNone(runtime.script_hint)
            self.assertEqual(download.call_count, 3)

    def test_layout_matches_track_length_and_rejects_ambiguous_data(self):
        def track(size, end):
            return {'itag': 140, 'contentLength': str(size),
                    'initRange': {'start': '0', 'end': '9'},
                    'indexRange': {'start': '10', 'end': str(end)}}
        ranges = launcher['capture_ranges']([track(500, 30), track(600, 31), track(600, 32), {}])
        self.assertEqual(ranges[('140', '500')], ('0-9', '10-30'))
        self.assertIsNone(ranges[('140', '600')])
        self.assertNotIn(('140', '700'), ranges)

    def test_only_use_complete_vod_results(self):
        class TestYdl:
            def add_info_extractor(self, ie):
                ie.ranges = {('140', '200'): ('0-5', '6-20')}

            def extract_info(self, *args, **kwargs):
                return self.info

            def sanitize_info(self, info, **kwargs):
                return info
        ydl = TestYdl()
        audio = {'format_id': '140-drc', 'filesize': 200, 'protocol': 'https',
                 'url': 'https://example.org/a', 'ext': 'm4a', 'vcodec': 'none'}
        video = {'format_id': '134', 'protocol': 'https', 'url': 'https://example.org/v',
                 'ext': 'mp4', 'acodec': 'none'}
        start = launcher['startup_info']
        ydl.info = {'id': 'example1234', 'duration': 65, 'live_status': 'not_live', 'formats': [audio, video]}
        self.assertEqual(start(ydl, 'example1234')['formats'][0]['init_range'], '0-5')
        self.assertIsNone(start(ydl, 'differentid'))
        ydl.info['live_status'] = 'is_live'
        self.assertIsNone(start(ydl, 'example1234'))
        ydl.info.update(live_status='not_live', formats=[audio])
        self.assertIsNone(start(ydl, 'example1234'))

    def test_public_player_cache_observes_replace_and_remove(self):
        with TemporaryDirectory() as root, patch.dict(os.environ, XDG_CACHE_HOME=root):
            directory, section = launcher['configure_player_cache']()
            instance = launcher['PlaybackRuntime']()
            key = 'player:https://example.org/code'
            with yt_dlp.YoutubeDL({'quiet': True}, auto_init=False) as ydl:
                ydl.cache.store(section, key, 'old')
                instance.player = 'old'
                instance.reuse_player(ydl, (directory, section))
                self.assertEqual(ydl.cache.load(section, key), 'old')
                self.assertEqual(ydl.cache.load(section, key), 'old')
                ydl.cache.store(section, key, 'replacement')
                self.assertEqual(ydl.cache.load(section, key), 'replacement')
                next((directory / section).glob('player*.json')).unlink()
                self.assertIsNone(ydl.cache.load(section, key))

    def test_renewal_uses_standard_metadata_and_client_selection(self):
        options = launcher['worker_options']
        args = ['--js-runtimes', 'node']
        self.assertIn('player_skip', options(args)['extractor_args']['youtube'])
        renewal = options(args, renew=True)['extractor_args']['youtube']
        self.assertNotIn('player_skip', renewal)
        self.assertNotIn('player_client', renewal)

    def test_renewal_reuses_only_public_scripts_and_reports_timings(self):
        runtime = launcher['runtime']
        self.addCleanup(setattr, runtime, 'scripts', {})
        script = 'https://www.youtube.com/s/player/123abc/js/en_US/base.js'
        runtime.scripts = {script: 'public'}
        renewal = launcher['RenewalIE']()
        self.assertEqual(renewal._load_player('oneVID00001', script), 'public')
        self.assertEqual(renewal._SUBTITLE_FORMATS, ('vtt',))
        with yt_dlp.YoutubeDL({'quiet': True}, auto_init=False) as ydl:
            def fake(instance, video_id, renew):
                self.assertTrue(renew)
                instance.urlopen('private-url')
                return {'id': video_id, 'formats': [{'format_id': '137'}]}
            with patch.object(ydl, 'urlopen', return_value=None) as original, \
                    patch.dict(launcher['timed_startup'].__globals__, startup_info=fake):
                info = launcher['timed_startup'](ydl, 'oneVID00001', True)
                self.assertIs(ydl.urlopen, original)
                self.assertEqual(set(info['_workerProfile']), {'open', 'cpu', 'extract'})
                self.assertTrue(all(isinstance(v, int) and v >= 0 for v in info['_workerProfile'].values()))

    def test_worker_uses_fresh_jars_and_recovers_from_invalid_requests(self):
        import io
        import json
        import sys

        with TemporaryDirectory() as root, patch.dict(os.environ, XDG_CACHE_HOME=root):
            first, second = root + '/one', root + '/two'
            ids = ['oneVID00001', 'twoVID00002']
            body = '\n'.join(['bad request', json.dumps(['VERIFYTEST1', first]),
                              json.dumps([ids[0], first]), json.dumps([ids[1], second, 'renew'])])
            results = io.StringIO()
            jars = []

            def fake(ydl, video, renew=False):
                if video == 'VERIFYTEST1':
                    raise ValueError('Sign in to confirm you’re not a bot')
                jars.append(ydl.cookiejar)
                return {'id': video, 'renew': renew}

            with patch.object(sys, 'stdin', io.StringIO(body)), patch.object(sys, 'stdout', results), \
                    patch.dict(launcher['serve'].__globals__, startup_info=fake):
                launcher['serve'](['--js-runtimes', 'node'])
            self.assertEqual(list(map(json.loads, results.getvalue().splitlines())),
                             [None, 'verification', {'id': ids[0], 'renew': False}, {'id': ids[1], 'renew': True}])
            self.assertIsNot(jars[0], jars[1])

    def test_sandbox_reuses_program_without_retaining_globals(self):
        from types import SimpleNamespace
        provider = SimpleNamespace(runtime_info=SimpleNamespace(path='node'))

        def construct(player, preprocessed, requests):
            import json
            return ('const data=' + json.dumps({'program': player, 'requests': requests}) + ';'
                    'console.log(JSON.stringify([data.program, data.requests, typeof process, typeof globalThis.old]));'
                    'globalThis.old = data.requests;')
        runtime = launcher['PlaybackRuntime']()
        try:
            import json
            runtime.scripts = {'public': 'program'}
            runtime.script_hint = ('public', 100)
            first = runtime.call(provider, construct, 'fixture', ['one'])
            self.assertEqual(runtime.scripts, {'public': 'program'})
            self.assertEqual(runtime.script_hint, ('public', 100))
            pid = runtime.process.pid
            second = runtime.call(provider, construct, 'fixture', ['two'])
            self.assertEqual(runtime.process.pid, pid)
            self.assertEqual(json.loads(first), ['fixture', ['one'], 'undefined', 'undefined'])
            self.assertEqual(json.loads(second), ['fixture', ['two'], 'undefined', 'undefined'])
            runtime.call(provider, construct, 'changed', [])
            self.assertNotEqual(runtime.process.pid, pid)
        finally:
            runtime.close()


if __name__ == '__main__':
    unittest.main()
