"""Production entry point for the pinned yt-dlp package."""

import os
from pathlib import Path
import sys
import time

import yt_dlp
from yt_dlp.version import __version__
from yt_dlp.extractor.youtube import YoutubeIE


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


if __name__ == '__main__':
    if os.getenv('MY_YOUTUBE_PLAYBACK_JSON') != '1':
        yt_dlp.main()
    else:
        sys.exit(playback())
