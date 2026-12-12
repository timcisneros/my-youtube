# Publisher live feeds

A publisher can deliver a continuous audio and video feed independently of YouTube. An operator can associate that feed with its exact broadcast on a normal watch URL. The video ID identifies the broadcast. It cannot supply the media.

Use this only for feeds the publisher permits the app to serve to its viewers, including guests. Verify the program, audio language, picture, regional edition, and distribution requirements before enabling a mapping. An audio playlist or another broadcast from the same channel is insufficient. The application does not verify that a supplied feed is the correct program.

## Provision the feed

1. Have the publisher or a separate trusted packager write rolling HLS into the shared data volume under `publisher-live/<video ID>/`. The production app sees this at `/app/data/publisher-live/<video ID>/`. Keep credentials and upstream URLs outside this directory. Treat every supported media file in the directory as playable by viewers of that broadcast.
2. Publish the segments before the playlists that reference them. Replace playlists using atomic renames. Retain enough previous segments to let existing players complete requests as the window advances. Use unique segment names across encoder restarts and delete expired segments. The packager must continue running independently of application restarts.
3. Once the feed is ready, write the catalog to `data/publisher-live/feeds.json` in the application root. Replace the example ID and metadata below with the verified broadcast. This file is operator-managed and has no web editing endpoint.
4. Use the normal release controller to start the application with the catalog. Each web process reads the catalog once at startup. Verify both the active and rollback configurations when changing the catalog. Keep the catalog entry in place during an upstream outage. Removing it and restarting restores normal YouTube routing for that ID.

Example for a test broadcast

```json
{
  "LocalLive01": {
    "title": "Local live test",
    "channelTitle": "Local publisher"
  }
}
```

Example media layout

```text
data/publisher-live/
  feeds.json
  LocalLive01/
    index.m3u8
    live.m3u8
    segment-000001.ts
    segment-000002.ts
```

## Media contract

The tested format is a master playlist named `index.m3u8` with H.264 video and AAC audio in MPEG-TS segments. List the bitrate, resolution and codecs of each variant. Use complete segments and a moving media sequence. Keep all referenced files in the same directory with plain filenames using letters, digits, dots, underscores and hyphens. The server accepts playlists up to 1 MiB and serves files ending in `.m3u8`, `.ts`, `.mp4` or `.m4s`. Use a dedicated directory without symlinks. Keep keys, remote references, byte ranges and signed URLs out of the playlists.

An ended media playlist or one left unchanged for more than three target durations is unavailable. Missing media never triggers YouTube extraction for a configured watch page. Stream tokens still scope requests to one video ID. The app supplies the title and channel from the catalog and omits YouTube-specific features such as chat, preview images, captions and downloads. Other IDs retain the usual playback path.

The release backup includes the catalog and skips the rolling broadcast directories. After a restore, start the packager and verify fresh playlists before directing viewers to the app.

## Verify a mapping

Open `/watch?v=LocalLive01` with the configured ID in a fresh guest session. Check the publisher source, same-origin media requests, advancing live window, unmuted audio decoding, and rendered frames beyond the original live window. Repeat with YouTube unavailable and after restarting the application. Verify at least one full program transition for a real feed.

To compare performance, use matched browser, network, resolution and program conditions. Measure time to first frame and sound, stalls per minute, dropped frames, and delay from the same event in the broadcast. Report failed sessions separately. Synthetic fixtures can verify the playback path and cannot establish faster delivery than YouTube.
