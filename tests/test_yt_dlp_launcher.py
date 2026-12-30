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


if __name__ == '__main__':
    unittest.main()
