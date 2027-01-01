"""Run inside the production image with PYTHONPATH=/opt/yt-dlp. No network required."""

import os
import runpy
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

import yt_dlp

launcher = runpy.run_path('/opt/yt-dlp/__main__.py')


class LauncherTests(unittest.TestCase):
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
            first = runtime.call(provider, construct, 'fixture', ['one'])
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
