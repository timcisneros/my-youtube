import { createWatchCaptionButton } from './captions.js';
import { installQualitySettings, installRateSettings } from './settings.js';
import { safePlayerCall, SVG_NS } from './lifecycle.js';

export function readAudioOnlyPreference() {
  try { return localStorage.getItem('player-audio-only') === '1'; } catch { return false; }
}

function persistAudioOnlyPreference(enabled) {
  try { localStorage.setItem('player-audio-only', enabled ? '1' : '0'); } catch {}
}

export function createWatchControls({
  video, player, engine, container, getQueue, queuePreferences, initialAudioOnlyEnabled, playerSeekTo,
  listen, setPlayerGlobal, addPlayerCleanup, setPlayerTimeout, clearPlayerTimeout
}) {
  var audioOnlyEnabled = initialAudioOnlyEnabled;

  // SVG namespace helper — pre-parse once, clone on reuse
  var _svgCache = {};
  function _parseSvgPaths(paths) {
    if (!_svgCache[paths]) {
      _svgCache[paths] = new DOMParser().parseFromString(
        '<svg xmlns="http://www.w3.org/2000/svg">' + paths + '</svg>', 'image/svg+xml'
      ).documentElement;
    }
    return _svgCache[paths];
  }
  function makeSvg(viewBox, paths) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    var parsed = _parseSvgPaths(paths);
    for (var i = 0; i < parsed.childNodes.length; i++) svg.appendChild(parsed.childNodes[i].cloneNode(true));
    return svg;
  }
  function _replaceSvgContent(svg, paths) {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var parsed = _parseSvgPaths(paths);
    for (var i = 0; i < parsed.childNodes.length; i++) svg.appendChild(parsed.childNodes[i].cloneNode(true));
  }

  // YouTube icon SVG templates
  var ytIcons = {
      PLAY: '<path d="M 17 8.6 L 10.89 4.99 C 9.39 4.11 7.5 5.19 7.5 6.93 C 7.5 6.93 7.5 6.93 7.5 6.93 L 7.5 29.06 C 7.5 30.8 9.39 31.88 10.89 31 C 10.89 31 10.89 31 10.89 31 L 17 27.4 C 17 27.4 17 27.4 17 27.4 C 17 27.4 17 27.4 17 27.4 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 Z M 17 8.6 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 V 27.4 C 17 27.4 17 27.4 17 27.4 C 17 27.4 17 27.4 17 27.4 L 33 18 C 33 18 33 18 33 18 C 33 18 33 18 33 18 V 18 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 Z" fill="white"/>',
      PAUSE: '<path d="M 12.75 4.5 L 9.75 4.5 C 9.15 4.5 8.58 4.73 8.15 5.15 C 7.73 5.58 7.5 6.15 7.5 6.75 L 7.5 29.25 C 7.5 29.84 7.73 30.41 8.15 30.84 C 8.58 31.26 9.15 31.5 9.75 31.5 L 12.75 31.5 C 13.34 31.5 13.91 31.26 14.34 30.84 C 14.76 30.41 15 29.84 15 29.25 L 15 6.75 C 15 6.15 14.76 5.58 14.34 5.15 C 13.91 4.73 13.34 4.5 12.75 4.5 Z M 26.25 4.5 L 23.25 4.5 C 22.65 4.5 22.08 4.73 21.65 5.15 C 21.23 5.58 21 6.15 21 6.75 V 29.25 C 21 29.84 21.23 30.41 21.65 30.84 C 22.08 31.26 22.65 31.5 23.25 31.5 L 26.25 31.5 C 26.84 31.5 27.41 31.26 27.84 30.84 C 28.26 30.41 28.5 29.84 28.5 29.25 V 6.75 L 28.5 6.75 C 28.5 6.15 28.26 5.58 27.84 5.15 C 27.41 4.73 26.84 4.5 26.25 4.5 Z" fill="white"/>',
      REPLAY: '<path d="M11.29 2.92C14.85 1.33 18.87 1.06 22.61 2.15L22.96 2.26C26.56 3.40 29.67 5.74 31.75 8.89L31.95 9.19C33.90 12.28 34.77 15.93 34.42 19.56L34.38 19.93C34.04 22.79 32.96 25.51 31.25 27.83C29.53 30.14 27.23 31.97 24.59 33.12C21.95 34.27 19.05 34.71 16.18 34.40C13.32 34.08 10.59 33.02 8.26 31.32L7.97 31.10C4.87 28.73 2.71 25.33 1.88 21.52L3.34 21.20L4.81 20.88C5.49 24.00 7.25 26.77 9.79 28.72L10.27 29.07C12.19 30.40 14.41 31.22 16.74 31.44C19.06 31.65 21.40 31.27 23.53 30.31C25.66 29.35 27.50 27.86 28.88 25.98C30.26 24.10 31.13 21.89 31.40 19.58L31.46 18.98C31.68 16.00 30.90 13.03 29.25 10.54C27.60 8.05 25.17 6.18 22.34 5.22L21.77 5.04C19.02 4.23 16.08 4.33 13.38 5.31C10.68 6.29 8.37 8.11 6.77 10.5H10.5L10.65 10.50C11.03 10.54 11.38 10.73 11.63 11.02C11.88 11.31 12.01 11.69 11.99 12.07C11.97 12.46 11.81 12.82 11.53 13.08C11.25 13.35 10.88 13.49 10.5 13.5H1.5V4.5L1.50 4.34C1.54 3.97 1.71 3.63 1.99 3.38C2.27 3.13 2.62 3.00 3 3.00C3.37 3.00 3.72 3.13 4.00 3.38C4.28 3.63 4.45 3.97 4.49 4.34L4.5 4.5V8.51C6.21 6.07 8.56 4.13 11.29 2.92ZM24 18L15 12.75V23.25L24 18ZM3.02 19.73C2.63 19.82 2.29 20.05 2.08 20.39C1.86 20.72 1.79 21.13 1.88 21.52L4.81 20.88C4.77 20.69 4.69 20.50 4.57 20.34C4.46 20.18 4.32 20.04 4.15 19.94C3.99 19.83 3.80 19.76 3.61 19.72C3.41 19.69 3.21 19.69 3.02 19.73Z" fill="white"/>',
      VOLUME: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.5C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2C11.92 1.98 11.75 2.01 11.60 2.08Z" fill="#fff"/><path d="M15.53 7.05C15.35 7.22 15.25 7.45 15.24 7.70C15.23 7.95 15.31 8.19 15.46 8.38L15.53 8.46L15.70 8.64C16.09 9.06 16.39 9.55 16.61 10.08L16.70 10.31C16.90 10.85 17 11.42 17 12L16.99 12.24C16.96 12.73 16.87 13.22 16.70 13.68L16.61 13.91C16.36 14.51 15.99 15.07 15.53 15.53C15.35 15.72 15.25 15.97 15.26 16.23C15.26 16.49 15.37 16.74 15.55 16.92C15.73 17.11 15.98 17.21 16.24 17.22C16.50 17.22 16.76 17.12 16.95 16.95C17.6 16.29 18.11 15.52 18.46 14.67L18.59 14.35C18.82 13.71 18.95 13.03 18.99 12.34L19 12C18.99 11.19 18.86 10.39 18.59 9.64L18.46 9.32C18.15 8.57 17.72 7.89 17.18 7.3L16.95 7.05L16.87 6.98C16.68 6.82 16.43 6.74 16.19 6.75C15.94 6.77 15.71 6.87 15.53 7.05Z" fill="#fff" transform="translate(18,12) scale(1) translate(-18,-12)"/><path d="M18.36 4.22C18.18 4.39 18.08 4.62 18.07 4.87C18.05 5.12 18.13 5.36 18.29 5.56L18.36 5.63L18.66 5.95C19.36 6.72 19.91 7.60 20.31 8.55L20.47 8.96C20.82 9.94 21 10.96 21 11.99L20.98 12.44C20.94 13.32 20.77 14.19 20.47 15.03L20.31 15.44C19.86 16.53 19.19 17.52 18.36 18.36C18.17 18.55 18.07 18.80 18.07 19.07C18.07 19.33 18.17 19.59 18.36 19.77C18.55 19.96 18.80 20.07 19.07 20.07C19.33 20.07 19.59 19.96 19.77 19.77C20.79 18.75 21.61 17.54 22.16 16.20L22.35 15.70C22.72 14.68 22.93 13.62 22.98 12.54L23 12C22.99 10.73 22.78 9.48 22.35 8.29L22.16 7.79C21.67 6.62 20.99 5.54 20.15 4.61L19.77 4.22L19.70 4.15C19.51 3.99 19.26 3.91 19.02 3.93C18.77 3.94 18.53 4.04 18.36 4.22Z" fill="#fff" transform="translate(22,12) scale(0) translate(-22,-12)"/></g>',
      VOLUME_HIGH: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.5C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2C11.92 1.98 11.75 2.01 11.60 2.08Z" fill="#fff"/><path d="M15.53 7.05C15.35 7.22 15.25 7.45 15.24 7.70C15.23 7.95 15.31 8.19 15.46 8.38L15.53 8.46L15.70 8.64C16.09 9.06 16.39 9.55 16.61 10.08L16.70 10.31C16.90 10.85 17 11.42 17 12L16.99 12.24C16.96 12.73 16.87 13.22 16.70 13.68L16.61 13.91C16.36 14.51 15.99 15.07 15.53 15.53C15.35 15.72 15.25 15.97 15.26 16.23C15.26 16.49 15.37 16.74 15.55 16.92C15.73 17.11 15.98 17.21 16.24 17.22C16.50 17.22 16.76 17.12 16.95 16.95C17.6 16.29 18.11 15.52 18.46 14.67L18.59 14.35C18.82 13.71 18.95 13.03 18.99 12.34L19 12C18.99 11.19 18.86 10.39 18.59 9.64L18.46 9.32C18.15 8.57 17.72 7.89 17.18 7.3L16.95 7.05L16.87 6.98C16.68 6.82 16.43 6.74 16.19 6.75C15.94 6.77 15.71 6.87 15.53 7.05Z" fill="#fff" transform="translate(18,12) scale(1) translate(-18,-12)"/><path d="M18.36 4.22C18.18 4.39 18.08 4.62 18.07 4.87C18.05 5.12 18.13 5.36 18.29 5.56L18.36 5.63L18.66 5.95C19.36 6.72 19.91 7.60 20.31 8.55L20.47 8.96C20.82 9.94 21 10.96 21 11.99L20.98 12.44C20.94 13.32 20.77 14.19 20.47 15.03L20.31 15.44C19.86 16.53 19.19 17.52 18.36 18.36C18.17 18.55 18.07 18.80 18.07 19.07C18.07 19.33 18.17 19.59 18.36 19.77C18.55 19.96 18.80 20.07 19.07 20.07C19.33 20.07 19.59 19.96 19.77 19.77C20.79 18.75 21.61 17.54 22.16 16.20L22.35 15.70C22.72 14.68 22.93 13.62 22.98 12.54L23 12C22.99 10.73 22.78 9.48 22.35 8.29L22.16 7.79C21.67 6.62 20.99 5.54 20.15 4.61L19.77 4.22L19.70 4.15C19.51 3.99 19.26 3.91 19.02 3.93C18.77 3.94 18.53 4.04 18.36 4.22Z" fill="#fff" transform="translate(22,12) scale(1) translate(-22,-12)"/></g>',
      VOLUME_MUTE: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1.00 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22.00 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.50C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2.00C11.92 1.98 11.75 2.01 11.60 2.08ZM4.94 8.4V8.40L11 4.76V19.23L4.94 15.6C4.38 15.26 3.92 14.80 3.58 14.25C3.24 13.70 3.05 13.07 3.00 12.43L3 12.17V11.83C2.99 11.14 3.17 10.46 3.51 9.86C3.85 9.25 4.34 8.75 4.94 8.4ZM21.29 8.29L19 10.58L16.70 8.29L16.63 8.22C16.43 8.07 16.19 7.99 15.95 8.00C15.70 8.01 15.47 8.12 15.29 8.29C15.12 8.47 15.01 8.70 15.00 8.95C14.99 9.19 15.07 9.43 15.22 9.63L15.29 9.70L17.58 12L15.29 14.29C15.19 14.38 15.12 14.49 15.06 14.61C15.01 14.73 14.98 14.87 14.98 15.00C14.98 15.13 15.01 15.26 15.06 15.39C15.11 15.51 15.18 15.62 15.28 15.71C15.37 15.81 15.48 15.88 15.60 15.93C15.73 15.98 15.86 16.01 15.99 16.01C16.12 16.01 16.26 15.98 16.38 15.93C16.50 15.87 16.61 15.80 16.70 15.70L19 13.41L21.29 15.70L21.36 15.77C21.56 15.93 21.80 16.01 22.05 15.99C22.29 15.98 22.53 15.88 22.70 15.70C22.88 15.53 22.98 15.29 22.99 15.05C23.00 14.80 22.93 14.56 22.77 14.36L22.70 14.29L20.41 12L22.70 9.70C22.80 9.61 22.87 9.50 22.93 9.38C22.98 9.26 23.01 9.12 23.01 8.99C23.01 8.86 22.98 8.73 22.93 8.60C22.88 8.48 22.81 8.37 22.71 8.28C22.62 8.18 22.51 8.11 22.39 8.06C22.26 8.01 22.13 7.98 22.00 7.98C21.87 7.98 21.73 8.01 21.61 8.06C21.49 8.12 21.38 8.19 21.29 8.29Z" fill="white"/></g>',
      SETTINGS: '<g transform="scale(1.5)"><path d="M12.84 1H11.15C10.72 .99 10.30 1.14 9.95 1.40C9.60 1.66 9.35 2.02 9.23 2.44L9.19 2.61C9.11 3.00 8.96 3.38 8.73 3.71C8.51 4.04 8.22 4.33 7.89 4.55L7.75 4.64C7.37 4.85 6.96 4.98 6.53 5.02C6.11 5.06 5.68 5.01 5.27 4.87C4.86 4.73 4.42 4.73 4.00 4.86C3.59 5.00 3.23 5.26 2.99 5.62L2.89 5.77L2.05 7.23C1.82 7.63 1.73 8.10 1.81 8.55C1.88 9.01 2.12 9.43 2.47 9.73L2.58 9.84C3.15 10.39 3.50 11.15 3.50 12L3.49 12.16C3.47 12.56 3.37 12.95 3.19 13.31C3.01 13.67 2.77 13.99 2.47 14.26C2.12 14.56 1.88 14.98 1.81 15.43C1.73 15.89 1.82 16.36 2.05 16.76L2.89 18.22L2.99 18.37C3.24 18.73 3.59 18.99 4.01 19.13C4.42 19.26 4.86 19.26 5.27 19.12L5.42 19.07C5.81 18.96 6.21 18.93 6.61 18.98C7.01 19.03 7.40 19.15 7.75 19.36L7.89 19.44C8.22 19.66 8.51 19.95 8.73 20.28C8.96 20.61 9.11 20.99 9.19 21.38C9.28 21.84 9.52 22.24 9.88 22.54C10.24 22.83 10.69 23.00 11.15 23H12.84C13.30 23.00 13.75 22.83 14.11 22.54C14.47 22.24 14.71 21.84 14.80 21.38C14.89 20.96 15.06 20.56 15.31 20.21C15.55 19.86 15.88 19.57 16.25 19.36L16.39 19.28C16.75 19.10 17.14 18.99 17.54 18.96C17.94 18.94 18.34 18.99 18.72 19.12L18.89 19.17C19.31 19.27 19.75 19.24 20.15 19.07C20.55 18.90 20.88 18.60 21.10 18.23L21.95 16.76C22.18 16.36 22.26 15.89 22.19 15.43C22.11 14.98 21.88 14.56 21.53 14.26C21.23 13.99 20.98 13.67 20.80 13.31C20.63 12.95 20.52 12.56 20.50 12.16L20.50 12C20.50 11.57 20.59 11.14 20.77 10.75C20.94 10.36 21.20 10.01 21.53 9.73C21.88 9.43 22.11 9.01 22.19 8.55C22.26 8.10 22.18 7.63 21.95 7.23L21.10 5.76C20.88 5.39 20.55 5.09 20.15 4.92C19.76 4.75 19.31 4.72 18.89 4.82L18.72 4.87C18.34 5.00 17.94 5.05 17.54 5.03C17.14 5.00 16.75 4.89 16.4 4.71L16.25 4.63C15.88 4.42 15.56 4.13 15.31 3.78C15.06 3.43 14.89 3.03 14.80 2.61C14.71 2.15 14.47 1.74 14.11 1.45C13.75 1.16 13.30 .99 12.84 1ZM11.15 3H12.84C12.98 3.70 13.26 4.36 13.68 4.94C14.09 5.52 14.63 6.01 15.25 6.37C15.87 6.72 16.55 6.94 17.26 7.01C17.97 7.08 18.69 6.99 19.37 6.76L20.21 8.23C19.67 8.69 19.24 9.27 18.94 9.92C18.65 10.57 18.50 11.28 18.50 12C18.50 12.71 18.65 13.42 18.95 14.07C19.24 14.72 19.67 15.29 20.21 15.76L19.37 17.23C18.69 16.99 17.97 16.91 17.26 16.98C16.55 17.05 15.86 17.27 15.25 17.63C14.63 17.98 14.09 18.47 13.68 19.05C13.26 19.63 12.98 20.29 12.84 21H11.15C11.01 20.29 10.73 19.63 10.31 19.05C9.90 18.47 9.36 17.98 8.75 17.62C8.13 17.27 7.44 17.05 6.73 16.98C6.02 16.91 5.30 16.99 4.62 17.23L3.78 15.76C4.32 15.29 4.75 14.71 5.05 14.06C5.34 13.41 5.49 12.71 5.5 12C5.50 11.28 5.34 10.57 5.05 9.92C4.75 9.27 4.32 8.69 3.78 8.23L4.62 6.76C5.30 7.00 6.02 7.08 6.73 7.01C7.44 6.94 8.13 6.72 8.75 6.37C9.36 6.01 9.90 5.52 10.31 4.94C10.73 4.36 11.01 3.70 11.15 3ZM12 8C10.94 8 9.92 8.42 9.17 9.17C8.42 9.92 8 10.93 8 12C8 13.06 8.42 14.07 9.17 14.82C9.92 15.57 10.94 16 12 16C13.06 16 14.08 15.57 14.83 14.82C15.58 14.07 16 13.06 16 12C16 10.93 15.58 9.92 14.83 9.17C14.08 8.42 13.06 8 12 8ZM12 10H12L12.20 10.01C12.69 10.06 13.15 10.29 13.48 10.65C13.81 11.02 14 11.50 14 12L13.99 12.20C13.95 12.58 13.80 12.95 13.55 13.25C13.31 13.55 12.98 13.78 12.62 13.90C12.25 14.02 11.85 14.03 11.48 13.93C11.11 13.83 10.77 13.62 10.51 13.34C10.25 13.05 10.08 12.69 10.02 12.31C9.96 11.93 10.01 11.54 10.17 11.18C10.32 10.83 10.58 10.53 10.91 10.32C11.23 10.11 11.61 10.00 12 10" fill="white"/></g>',
      FULLSCREEN: '<path d="M10 3H3V10C3 10.26 3.10 10.51 3.29 10.70C3.48 10.89 3.73 11 4 11C4.26 11 4.51 10.89 4.70 10.70C4.89 10.51 5 10.26 5 10V6.41L9.29 10.70L9.36 10.77C9.56 10.92 9.80 11.00 10.04 10.99C10.29 10.98 10.52 10.87 10.70 10.70C10.87 10.52 10.98 10.29 10.99 10.04C11.00 9.80 10.92 9.56 10.77 9.36L10.70 9.29L6.41 5H10C10.26 5 10.51 4.89 10.70 4.70C10.89 4.51 11 4.26 11 4C11 3.73 10.89 3.48 10.70 3.29C10.51 3.10 10.26 3 10 3ZM20 13C19.73 13 19.48 13.10 19.29 13.29C19.10 13.48 19 13.73 19 14V17.58L14.70 13.29L14.63 13.22C14.43 13.07 14.19 12.99 13.95 13.00C13.70 13.01 13.47 13.12 13.29 13.29C13.12 13.47 13.01 13.70 13.00 13.95C12.99 14.19 13.07 14.43 13.22 14.63L13.29 14.70L17.58 19H14C13.73 19 13.48 19.10 13.29 19.29C13.10 19.48 13 19.73 13 20C13 20.26 13.10 20.51 13.29 20.70C13.48 20.89 13.73 21 14 21H21V14C21 13.73 20.89 13.48 20.70 13.29C20.51 13.10 20.26 13 20 13Z" fill="white"/>',
      FULLSCREEN_VB: '0 0 24 24',
      EXIT_FULLSCREEN: '<path d="M3.29 3.29C3.11 3.46 3.01 3.70 3.00 3.94C2.98 4.19 3.06 4.43 3.22 4.63L3.29 4.70L7.58 8.99H5C4.73 8.99 4.48 9.10 4.29 9.29C4.10 9.47 4 9.73 4 9.99C4 10.26 4.10 10.51 4.29 10.70C4.48 10.89 4.73 10.99 5 10.99H11V4.99C11 4.73 10.89 4.47 10.70 4.29C10.51 4.10 10.26 3.99 10 3.99C9.73 3.99 9.48 4.10 9.29 4.29C9.10 4.47 9 4.73 9 4.99V7.58L4.70 3.29L4.63 3.22C4.43 3.06 4.19 2.98 3.94 3.00C3.70 3.01 3.46 3.11 3.29 3.29ZM19 13H13V19C13 19.26 13.10 19.51 13.29 19.70C13.48 19.89 13.73 20 14 20C14.26 20 14.51 19.89 14.70 19.70C14.89 19.51 15 19.26 15 19V16.41L19.29 20.70L19.36 20.77C19.56 20.92 19.80 21.00 20.04 20.99C20.29 20.98 20.52 20.87 20.70 20.70C20.87 20.52 20.98 20.29 20.99 20.04C21.00 19.80 20.92 19.56 20.77 19.36L20.70 19.29L16.41 15H19C19.26 15 19.51 14.89 19.70 14.70C19.89 14.51 20 14.26 20 14C20 13.73 19.89 13.48 19.70 13.29C19.51 13.10 19.26 13 19 13Z" fill="white"/>',
      EXIT_FULLSCREEN_VB: '0 0 24 24',
      CLOSED_CAPTIONS_ON: '<g transform="scale(1.5)"><path d="M21 3H3C2.46 3 1.96 3.21 1.58 3.58C1.21 3.96 1 4.46 1 5V19C1 19.53 1.21 20.03 1.58 20.41C1.96 20.78 2.46 21 3 21H21C21.53 21 22.03 20.78 22.41 20.41C22.78 20.03 23 19.53 23 19V5C23 4.46 22.78 3.96 22.41 3.58C22.03 3.21 21.53 3 21 3ZM9.03 8.08L9.29 8.16C9.79 8.35 10.24 8.65 10.60 9.05L10.77 9.26L10.83 9.34C10.96 9.55 11.01 9.80 10.96 10.05C10.92 10.29 10.79 10.51 10.59 10.66C10.40 10.81 10.15 10.89 9.91 10.87C9.66 10.85 9.43 10.74 9.26 10.57L9.19 10.49L9.11 10.39C8.98 10.24 8.81 10.12 8.62 10.05L8.54 10.02C8.32 9.97 8.10 10.00 7.91 10.11C7.67 10.24 7.48 10.43 7.35 10.67L7.28 10.79C7.09 11.16 6.99 11.58 7 12L7.00 12.16C7.02 12.52 7.11 12.88 7.28 13.20L7.35 13.32C7.48 13.56 7.67 13.75 7.91 13.88L7.99 13.92C8.16 14.00 8.35 14.02 8.54 13.97L8.62 13.94C8.85 13.85 9.05 13.70 9.19 13.50L9.26 13.43C9.44 13.24 9.68 13.13 9.93 13.12C10.19 13.11 10.44 13.20 10.63 13.37C10.82 13.53 10.94 13.77 10.97 14.02C11.00 14.27 10.93 14.53 10.77 14.73C10.39 15.23 9.88 15.61 9.29 15.83L9.03 15.91C8.43 16.06 7.79 16.01 7.21 15.77L6.97 15.65C6.42 15.35 5.95 14.90 5.64 14.36L5.50 14.12C5.21 13.55 5.04 12.92 5.00 12.27L5 12C4.99 11.26 5.17 10.53 5.50 9.87L5.64 9.63C5.96 9.09 6.42 8.64 6.97 8.34C7.60 8.00 8.34 7.91 9.03 8.08ZM17.03 8.08L17.29 8.16C17.79 8.35 18.24 8.65 18.60 9.05L18.77 9.26L18.83 9.34C18.96 9.55 19.01 9.80 18.96 10.05C18.92 10.29 18.79 10.51 18.59 10.66C18.40 10.81 18.15 10.89 17.91 10.87C17.66 10.85 17.43 10.74 17.26 10.57L17.19 10.49L17.11 10.39C16.98 10.24 16.81 10.12 16.62 10.05L16.54 10.02C16.32 9.97 16.10 10.00 15.91 10.11C15.67 10.24 15.48 10.43 15.35 10.67L15.28 10.79C15.09 11.16 14.99 11.58 15 12L15.00 12.16C15.02 12.52 15.11 12.88 15.28 13.20L15.35 13.32C15.48 13.56 15.67 13.75 15.91 13.88L15.99 13.92C16.16 14.00 16.35 14.02 16.54 13.97L16.62 13.94C16.85 13.85 17.05 13.70 17.19 13.50L17.26 13.43C17.44 13.24 17.68 13.13 17.93 13.12C18.19 13.11 18.44 13.20 18.63 13.37C18.82 13.53 18.94 13.77 18.97 14.02C19.00 14.27 18.93 14.53 18.77 14.73C18.39 15.23 17.88 15.61 17.29 15.83L17.03 15.91C16.43 16.06 15.79 16.01 15.21 15.77L14.97 15.65C14.42 15.35 13.95 14.90 13.64 14.36L13.50 14.12C13.21 13.55 13.04 12.92 13.00 12.27L13 12C12.99 11.26 13.17 10.53 13.50 9.87L13.64 9.63C13.96 9.09 14.42 8.64 14.97 8.34C15.60 8.00 16.34 7.91 17.03 8.08Z" fill="white"/></g>',
      CLOSED_CAPTIONS: '<g transform="scale(1.5)"><path d="M21.20 3.01L21 3H3L2.79 3.01C2.30 3.06 1.84 3.29 1.51 3.65C1.18 4.02 .99 4.50 1 5V19L1.01 19.20C1.05 19.66 1.26 20.08 1.58 20.41C1.91 20.73 2.33 20.94 2.79 20.99L3 21H21L21.20 20.98C21.66 20.94 22.08 20.73 22.41 20.41C22.73 20.08 22.94 19.66 22.99 19.20L23 19V5C23.00 4.50 22.81 4.02 22.48 3.65C22.15 3.29 21.69 3.06 21.20 3.01ZM3 19V5H21V19H3ZM6.97 8.34C6.42 8.64 5.96 9.09 5.64 9.63L5.50 9.87C5.16 10.53 4.99 11.26 5 12L5.00 12.27C5.04 12.92 5.21 13.55 5.50 14.12L5.64 14.36C5.96 14.90 6.42 15.35 6.97 15.65L7.21 15.77C7.79 16.01 8.43 16.06 9.03 15.91L9.29 15.83C9.88 15.61 10.39 15.23 10.77 14.73C10.93 14.53 11.00 14.27 10.97 14.02C10.94 13.77 10.82 13.53 10.63 13.37C10.44 13.20 10.19 13.11 9.93 13.12C9.68 13.13 9.44 13.24 9.26 13.43L9.19 13.50C9.05 13.70 8.85 13.85 8.62 13.94L8.54 13.97C8.35 14.02 8.16 14.00 7.99 13.92L7.91 13.88C7.67 13.75 7.48 13.56 7.35 13.32L7.28 13.20C7.11 12.88 7.02 12.52 7.00 12.16L7 12C6.99 11.58 7.09 11.16 7.28 10.79L7.35 10.67C7.48 10.43 7.67 10.24 7.91 10.11C8.10 10.00 8.32 9.97 8.54 10.02L8.62 10.05C8.81 10.12 8.98 10.24 9.11 10.39L9.19 10.49L9.26 10.57C9.43 10.74 9.66 10.85 9.91 10.87C10.15 10.89 10.40 10.81 10.59 10.66C10.79 10.51 10.92 10.29 10.96 10.05C11.01 9.80 10.96 9.55 10.83 9.34L10.77 9.26L10.60 9.05C10.24 8.65 9.79 8.35 9.29 8.16L9.03 8.08C8.34 7.91 7.60 8.00 6.97 8.34ZM14.97 8.34C14.42 8.64 13.96 9.09 13.64 9.63L13.50 9.87C13.16 10.53 12.99 11.26 13 12L13.00 12.27C13.04 12.92 13.21 13.55 13.50 14.12L13.64 14.36C13.96 14.90 14.42 15.35 14.97 15.65L15.21 15.77C15.79 16.01 16.43 16.06 17.03 15.91L17.29 15.83C17.88 15.61 18.39 15.23 18.77 14.73C18.93 14.53 19.00 14.27 18.97 14.02C18.94 13.77 18.82 13.53 18.63 13.37C18.44 13.20 18.19 13.11 17.93 13.12C17.68 13.13 17.44 13.24 17.26 13.43L17.19 13.50C17.05 13.70 16.85 13.85 16.62 13.94L16.54 13.97C16.35 14.02 16.16 14.00 15.99 13.92L15.91 13.88C15.67 13.75 15.48 13.56 15.35 13.32L15.28 13.20C15.11 12.88 15.02 12.52 15.00 12.16L15 12C14.99 11.58 15.09 11.16 15.28 10.79L15.35 10.67C15.48 10.43 15.67 10.24 15.91 10.11C16.10 10.00 16.32 9.97 16.54 10.02L16.62 10.05C16.81 10.12 16.98 10.24 17.11 10.39L17.19 10.49L17.26 10.57C17.43 10.74 17.66 10.85 17.91 10.87C18.15 10.89 18.40 10.81 18.59 10.66C18.79 10.51 18.92 10.29 18.96 10.05C19.01 9.80 18.96 9.55 18.83 9.34L18.77 9.26L18.60 9.05C18.24 8.65 17.79 8.35 17.29 8.16L17.03 8.08C16.34 7.91 15.60 8.00 14.97 8.34Z" fill="white"/></g>'
  };

  // --- Build custom DOM structure ---

  // This surface has a complete control set of its own. Keep the native
  // control bar disabled even if a browser restored the media element's
  // controls state before the player runtime attached.
  video.controls = false;
  video.removeAttribute('controls');
  if (video.controlsList && video.controlsList.add) video.controlsList.add('nodownload');

  // Create video container wrapper
  var videoContainer = document.createElement('div');
  videoContainer.className = 'player-video-container';
  container.insertBefore(videoContainer, video);
  videoContainer.appendChild(video);

  // Flash feedback element
  var flash = document.createElement('div');
  flash.className = 'player-flash';
  videoContainer.appendChild(flash);

  // Caption overlay
  var captionOverlay = document.createElement('div');
  captionOverlay.className = 'custom-caption-container';
  videoContainer.appendChild(captionOverlay);

  // Controls container
  var controlsContainer = document.createElement('div');
  controlsContainer.className = 'player-controls-container';
  controlsContainer.setAttribute('shown', '');
  container.appendChild(controlsContainer);

  // Controls bar
  var controlsBar = document.createElement('div');
  controlsBar.className = 'player-controls-bar';
  controlsContainer.appendChild(controlsBar);

  // Play button
  var playBtn = document.createElement('button');
  playBtn.className = 'player-play-btn';
  playBtn.appendChild(makeSvg('0 0 36 36', ytIcons.PLAY));
  controlsBar.appendChild(playBtn);

  // Queue-scoped Next transport. It is revealed only when a real queue
  // successor exists, so it never advances somewhere that is not shown in
  // Up next or silently changes meaning to a replay action.
  var nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'player-next-btn';
  nextBtn.hidden = true;
  nextBtn.setAttribute('aria-keyshortcuts', 'Shift+N');
  nextBtn.appendChild(makeSvg('0 0 36 36',
    '<path d="M5 5V31L24 18L5 5ZM27 5V31H31V5H27Z" fill="white"/>'));
  nextBtn.addEventListener('click', function () { getQueue()?.advanceQueueHead(); });
  controlsBar.appendChild(nextBtn);

  // Volume pill
  var volumePill = document.createElement('div');
  volumePill.className = 'volume-pill';
  var muteBtn = document.createElement('button');
  muteBtn.className = 'player-mute-btn';
  muteBtn.appendChild(makeSvg('0 0 36 36', ytIcons.VOLUME_HIGH));
  volumePill.appendChild(muteBtn);
  var volBarContainer = document.createElement('div');
  volBarContainer.className = 'player-volume-bar-container';
  var volBar = document.createElement('input');
  volBar.type = 'range';
  volBar.className = 'player-volume-bar';
  volBar.min = '0';
  volBar.max = '100';
  volBar.value = '100';
  volBarContainer.appendChild(volBar);
  volumePill.appendChild(volBarContainer);
  controlsBar.appendChild(volumePill);

  // Time display
  var timeDisplay = document.createElement('span');
  timeDisplay.className = 'player-time-display';
  timeDisplay.textContent = '0:00 / 0:00';
  controlsBar.appendChild(timeDisplay);

  // Spacer
  var spacer = document.createElement('span');
  spacer.className = 'player-spacer';
  controlsBar.appendChild(spacer);

  // Right pill
  var rightPill = document.createElement('div');
  rightPill.className = 'right-pill';

  var captionButton = createWatchCaptionButton({
    player, makeSvg, ytIcons, replaceSvgContent: _replaceSvgContent, setPlayerGlobal
  });
  var ccBtn = captionButton.button;
  rightPill.appendChild(ccBtn);
  // Settings button
  var settingsBtn = document.createElement('button');
  settingsBtn.className = 'player-settings-btn yt-hd-badge';
  settingsBtn.appendChild(makeSvg('0 0 36 36', ytIcons.SETTINGS));
  rightPill.appendChild(settingsBtn);

  // Fullscreen button
  var fullscreenBtn = document.createElement('button');
  fullscreenBtn.className = 'player-fullscreen-btn';
  fullscreenBtn.appendChild(makeSvg('0 0 24 24', ytIcons.FULLSCREEN));
  rightPill.appendChild(fullscreenBtn);

  controlsBar.appendChild(rightPill);

  // --- Overflow menu ---
  var overflowMenu = document.createElement('div');
  overflowMenu.className = 'player-overflow-menu player-menu-hidden';

  // Overflow menu icon paths (YouTube 24-unit icons)
  var menuIconPaths = {
    quality: 'M9 3C8.11 2.99 7.25 3.29 6.54 3.83C5.84 4.38 5.34 5.14 5.12 6H3C2.73 6 2.48 6.10 2.29 6.29C2.10 6.48 2 6.73 2 7C2 7.26 2.10 7.51 2.29 7.70C2.48 7.89 2.73 8 3 8H5.12C5.34 8.85 5.84 9.61 6.55 10.16C7.25 10.70 8.11 10.99 9 10.99C9.88 10.99 10.74 10.70 11.44 10.16C12.15 9.61 12.65 8.85 12.87 8H21C21.26 8 21.51 7.89 21.70 7.70C21.89 7.51 22 7.26 22 7C22 6.73 21.89 6.48 21.70 6.29C21.51 6.10 21.26 6 21 6H12.87C12.65 5.14 12.15 4.38 11.45 3.83C10.74 3.29 9.88 2.99 9 3ZM9 5C9.53 5 10.03 5.21 10.41 5.58C10.78 5.96 11 6.46 11 7C11 7.53 10.78 8.03 10.41 8.41C10.03 8.78 9.53 9 9 9C8.46 9 7.96 8.78 7.58 8.41C7.21 8.03 7 7.53 7 7C7 6.46 7.21 5.96 7.58 5.58C7.96 5.21 8.46 5 9 5ZM15 13C14.11 12.99 13.25 13.29 12.54 13.83C11.84 14.38 11.34 15.14 11.12 16H3C2.73 16 2.48 16.10 2.29 16.29C2.10 16.48 2 16.73 2 17C2 17.26 2.10 17.51 2.29 17.70C2.48 17.89 2.73 18 3 18H11.12C11.34 18.85 11.84 19.61 12.55 20.16C13.25 20.70 14.11 20.99 15 20.99C15.88 20.99 16.74 20.70 17.44 20.16C18.15 19.61 18.65 18.85 18.87 18H21C21.26 18 21.51 17.89 21.70 17.70C21.89 17.51 22 17.26 22 17C22 16.73 21.89 16.48 21.70 16.29C21.51 16.10 21.26 16 21 16H18.87C18.65 15.14 18.15 14.38 17.45 13.83C16.74 13.29 15.88 12.99 15 13ZM15 15C15.53 15 16.03 15.21 16.41 15.58C16.78 15.96 17 16.46 17 17C17 17.53 16.78 18.03 16.41 18.41C16.03 18.78 15.53 19 15 19C14.46 19 13.96 18.78 13.58 18.41C13.21 18.03 13 17.53 13 17C13 16.46 13.21 15.96 13.58 15.58C13.96 15.21 14.46 15 15 15Z',
    speed: 'M12 1c1.44 0 2.87.28 4.21.83a11 11 0 0 1 3.45 2.27l-1.81 1.05A9 9 0 0 0 3 12a9 9 0 0 0 18-.00l-.01-.44a8.99 8.99 0 0 0-.14-1.20l1.81-1.05A11.00 11.00 0 0 1 10.51 22.9 11 11 0 0 1 12 1Zm7.08 6.25-7.96 3.25a1.74 1.74 0 1 0 1.73 2.99l6.80-5.26a.57.57 0 0 0-.56-.98Z',
    captions: 'M21.20 3.01L21 3H3L2.79 3.01C2.30 3.06 1.84 3.29 1.51 3.65C1.18 4.02 .99 4.50 1 5V19L1.01 19.20C1.05 19.66 1.26 20.08 1.58 20.41C1.91 20.73 2.33 20.94 2.79 20.99L3 21H21L21.20 20.98C21.66 20.94 22.08 20.73 22.41 20.41C22.73 20.08 22.94 19.66 22.99 19.20L23 19V5C23.00 4.50 22.81 4.02 22.48 3.65C22.15 3.29 21.69 3.06 21.20 3.01ZM3 19V5H21V19H3ZM6.97 8.34C6.42 8.64 5.96 9.09 5.64 9.63L5.50 9.87C5.16 10.53 4.99 11.26 5 12L5.00 12.27C5.04 12.92 5.21 13.55 5.50 14.12L5.64 14.36C5.96 14.90 6.42 15.35 6.97 15.65L7.21 15.77C7.79 16.01 8.43 16.06 9.03 15.91L9.29 15.83C9.88 15.61 10.39 15.23 10.77 14.73C10.93 14.53 11.00 14.27 10.97 14.02C10.94 13.77 10.82 13.53 10.63 13.37C10.44 13.20 10.19 13.11 9.93 13.12C9.68 13.13 9.44 13.24 9.26 13.43L9.19 13.50C9.05 13.70 8.85 13.85 8.62 13.94L8.54 13.97C8.35 14.02 8.16 14.00 7.99 13.92L7.91 13.88C7.67 13.75 7.48 13.56 7.35 13.32L7.28 13.20C7.11 12.88 7.02 12.52 7.00 12.16L7 12C6.99 11.58 7.09 11.16 7.28 10.79L7.35 10.67C7.48 10.43 7.67 10.24 7.91 10.11C8.10 10.00 8.32 9.97 8.54 10.02L8.62 10.05C8.81 10.12 8.98 10.24 9.11 10.39L9.19 10.49L9.26 10.57C9.43 10.74 9.66 10.85 9.91 10.87C10.15 10.89 10.40 10.81 10.59 10.66C10.79 10.51 10.92 10.29 10.96 10.05C11.01 9.80 10.96 9.55 10.83 9.34L10.77 9.26L10.60 9.05C10.24 8.65 9.79 8.35 9.29 8.16L9.03 8.08C8.34 7.91 7.60 8.00 6.97 8.34ZM14.97 8.34C14.42 8.64 13.96 9.09 13.64 9.63L13.50 9.87C13.16 10.53 12.99 11.26 13 12L13.00 12.27C13.04 12.92 13.21 13.55 13.50 14.12L13.64 14.36C13.96 14.90 14.42 15.35 14.97 15.65L15.21 15.77C15.79 16.01 16.43 16.06 17.03 15.91L17.29 15.83C17.88 15.61 18.39 15.23 18.77 14.73C18.93 14.53 19.00 14.27 18.97 14.02C18.94 13.77 18.82 13.53 18.63 13.37C18.44 13.20 18.19 13.11 17.93 13.12C17.68 13.13 17.44 13.24 17.26 13.43L17.19 13.50C17.05 13.70 16.85 13.85 16.62 13.94L16.54 13.97C16.35 14.02 16.16 14.00 15.99 13.92L15.91 13.88C15.67 13.75 15.48 13.56 15.35 13.32L15.28 13.20C15.11 12.88 15.02 12.52 15.00 12.16L15 12C14.99 11.58 15.09 11.16 15.28 10.79L15.35 10.67C15.48 10.43 15.67 10.24 15.91 10.11C16.10 10.00 16.32 9.97 16.54 10.02L16.62 10.05C16.81 10.12 16.98 10.24 17.11 10.39L17.19 10.49L17.26 10.57C17.43 10.74 17.66 10.85 17.91 10.87C18.15 10.89 18.40 10.81 18.59 10.66C18.79 10.51 18.92 10.29 18.96 10.05C19.01 9.80 18.96 9.55 18.83 9.34L18.77 9.26L18.60 9.05C18.24 8.65 17.79 8.35 17.29 8.16L17.03 8.08C16.34 7.91 15.60 8.00 14.97 8.34Z',
    pictureInPicture: 'M19 11h-8v6h8v-6Zm2-8H3C1.9 3 1 3.9 1 5v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2Zm0 16H3V5h18v14Z',
    loop: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
    autoplayOff: 'M21 3L3 3v18h18V3zM9 16V8l8 4-8 4z',
    autoplayOn: 'M21 1H3v18h18V1zM9 14V6l8 4-8 4zm12 8H3v2h18v-2z',
    // Material headphones glyph: a recognizable audio-only control at the
    // same 24-unit size and visual weight as the other menu icons.
    audioOnly: 'M12 1a9 9 0 0 0-9 9v7c0 1.66 1.34 3 3 3h3v-8H5v-2c0-3.87 3.13-7 7-7s7 3.13 7 7v2h-4v8h3c1.66 0 3-1.34 3-3v-7c0-4.97-4.03-9-9-9z',
    download: 'M12 2a1 1 0 00-1 1v11.586l-4.293-4.293a1 1 0 10-1.414 1.414L12 18.414l6.707-6.707a1 1 0 10-1.414-1.414L13 14.586V3a1 1 0 00-1-1Zm7 18H5a1 1 0 000 2h14a1 1 0 000-2Z'
  };

  function makeMenuIcon(pathD) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.classList.add('material-svg-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', pathD);
    svg.appendChild(p);
    return svg;
  }

  function makeMenuCheckmark() {
    return makeMenuIcon('M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z');
  }

  var chevronSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="%23aaa" width="18" height="18"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>';
  var chevronDataUri = 'data:image/svg+xml,' + encodeURIComponent(chevronSvg.replace(/%23/g, '#'));

  function makeOverflowRow(iconPath, label, stateText, hasChevron) {
    var btn = document.createElement('button');
    btn.appendChild(makeMenuIcon(iconPath));
    var nameSpan = document.createElement('span');
    nameSpan.className = 'player-overflow-name';
    nameSpan.textContent = label;
    btn.appendChild(nameSpan);
    var stateSpan = document.createElement('span');
    stateSpan.className = 'player-overflow-state';
    stateSpan.textContent = stateText;
    btn.appendChild(stateSpan);
    var chevron = document.createElement('span');
    chevron.className = 'player-overflow-chevron';
    if (hasChevron) chevron.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z" fill="#aaa"/></svg>';
    btn.appendChild(chevron);
    return { button: btn, stateSpan: stateSpan };
  }

  // Quality row
  var qualityRow = makeOverflowRow(menuIconPaths.quality, 'Quality', 'Auto', true);
  overflowMenu.appendChild(qualityRow.button);

  // Playback speed row
  var speedRow = makeOverflowRow(menuIconPaths.speed, 'Playback speed', 'Normal', true);
  overflowMenu.appendChild(speedRow.button);

  // Subtitles/CC row
  var captionRow = makeOverflowRow(menuIconPaths.captions, 'Subtitles/CC', 'Off', true);
  var _captionOverflowStateSpan = captionRow.stateSpan;
  overflowMenu.appendChild(captionRow.button);

  // Picture-in-Picture uses the standard API where available and retains
  // WebKit's presentation-mode API as a fallback for older Safari builds.
  var pictureInPictureRow = makeOverflowRow(
    menuIconPaths.pictureInPicture,
    'Picture in picture',
    'Off',
    false
  );
  function supportsStandardPictureInPicture() {
    return !video.disablePictureInPicture
      && document.pictureInPictureEnabled !== false
      && typeof video.requestPictureInPicture === 'function'
      && typeof document.exitPictureInPicture === 'function';
  }
  function supportsWebKitPictureInPicture() {
    if (typeof video.webkitSetPresentationMode !== 'function') return false;
    if (typeof video.webkitSupportsPresentationMode !== 'function') return true;
    try { return video.webkitSupportsPresentationMode('picture-in-picture'); } catch (e) { return false; }
  }
  function isPictureInPictureActive() {
    return document.pictureInPictureElement === video
      || video.webkitPresentationMode === 'picture-in-picture';
  }
  function updatePictureInPictureRow() {
    var supported = supportsStandardPictureInPicture() || supportsWebKitPictureInPicture();
    var active = supported && isPictureInPictureActive();
    pictureInPictureRow.button.disabled = !supported;
    pictureInPictureRow.button.setAttribute('aria-pressed', active ? 'true' : 'false');
    pictureInPictureRow.stateSpan.textContent = supported ? (active ? 'On' : 'Off') : 'Unavailable';
    pictureInPictureRow.button.title = supported
      ? (active ? 'Exit picture in picture' : 'Open picture in picture')
      : 'Picture in picture is not available in this browser';
  }
  pictureInPictureRow.button.addEventListener('click', function () {
    if (pictureInPictureRow.button.disabled) return;
    var operation;
    try {
      if (supportsStandardPictureInPicture()) {
        operation = document.pictureInPictureElement === video
          ? document.exitPictureInPicture()
          : video.requestPictureInPicture();
      } else {
        video.webkitSetPresentationMode(isPictureInPictureActive() ? 'inline' : 'picture-in-picture');
        operation = Promise.resolve();
      }
    } catch (error) {
      operation = Promise.reject(error);
    }
    pictureInPictureRow.button.disabled = true;
    Promise.resolve(operation).catch(function (error) {
      console.warn('[picture-in-picture]', error.message || error);
    }).finally(updatePictureInPictureRow);
  });
  listen(video, 'enterpictureinpicture', updatePictureInPictureRow);
  listen(video, 'leavepictureinpicture', updatePictureInPictureRow);
  listen(video, 'webkitpresentationmodechanged', updatePictureInPictureRow);

  updatePictureInPictureRow();
  overflowMenu.appendChild(pictureInPictureRow.button);

  // Loop toggle row
  var loopRow = makeOverflowRow(menuIconPaths.loop, 'Loop', 'Off', false);
  loopRow.button.addEventListener('click', function () {
    video.loop = !video.loop;
    loopRow.stateSpan.textContent = video.loop ? 'On' : 'Off';
    if (video.loop && player.prepareLoopPlayback) player.prepareLoopPlayback();
  });
  overflowMenu.appendChild(loopRow.button);

  // Autoplay toggle row
  var autoplayRow = makeOverflowRow(menuIconPaths.autoplayOff, 'Autoplay', queuePreferences.autoplayNextEnabled ? 'On' : 'Off', false);
  autoplayRow.button.setAttribute('aria-pressed', queuePreferences.autoplayNextEnabled ? 'true' : 'false');
  autoplayRow.button.title = 'Automatically play another video when this one ends';
  autoplayRow.button.addEventListener('click', function () {
    queuePreferences.toggleAutoplayNext();
    autoplayRow.stateSpan.textContent = queuePreferences.autoplayNextEnabled ? 'On' : 'Off';
    autoplayRow.button.setAttribute('aria-pressed', queuePreferences.autoplayNextEnabled ? 'true' : 'false');
    if (queuePreferences.autoplayNextEnabled) getQueue()?.prepareCurrentQueueHead();
    else getQueue()?.abandonPlaybackHandoff();
  });
  overflowMenu.appendChild(autoplayRow.button);

  var handoffPolicyRow = makeOverflowRow(
    menuIconPaths.autoplayOn,
    'Seamless transitions',
    '',
    true
  );
  function handoffPolicyStateText() {
    if (queuePreferences.seamlessHandoffPolicy === 'always') return 'Always';
    if (queuePreferences.seamlessHandoffPolicy === 'never') return 'Never';
    return queuePreferences.dataSaverEnabled() ? 'Auto · saving data' : 'Auto';
  }
  function syncHandoffPolicyRow() {
    handoffPolicyRow.stateSpan.textContent = handoffPolicyStateText();
    handoffPolicyRow.button.title = queuePreferences.seamlessHandoffPolicy === 'auto'
      ? (queuePreferences.dataSaverEnabled()
        ? 'Data Saver is on, so the next video will not be buffered early'
        : 'Buffer the next video early unless browser Data Saver is enabled')
      : (queuePreferences.seamlessHandoffPolicy === 'always'
        ? 'Always buffer the next video early for an instant transition'
        : 'Never buffer the next video before playback advances');
  }
  syncHandoffPolicyRow();
  overflowMenu.appendChild(handoffPolicyRow.button);

  // Audio-only playback uses the provider's audio representation rather
  // than hiding a still-downloading video track.
  var audioOnlyRow = makeOverflowRow(menuIconPaths.audioOnly, 'Audio only', audioOnlyEnabled ? 'On' : 'Off', false);
  var audioOnlyTransitionPending = false;
  function currentAudioOnlyState() {
    if (!player.getAudioOnlyState) {
      return { enabled: audioOnlyEnabled, active: false, supported: false };
    }
    try { return player.getAudioOnlyState(); } catch (e) {
      return { enabled: audioOnlyEnabled, active: false, supported: null };
    }
  }
  function syncAudioOnlyState(state) {
    state = state || currentAudioOnlyState();
    audioOnlyEnabled = !!state.enabled;
    var unavailable = audioOnlyEnabled && state.supported === false;
    audioOnlyRow.stateSpan.textContent = unavailable ? 'Unavailable' : (audioOnlyEnabled ? 'On' : 'Off');
    audioOnlyRow.button.setAttribute('aria-pressed', audioOnlyEnabled ? 'true' : 'false');
    audioOnlyRow.button.title = unavailable
      ? 'This source combines audio and video, so it cannot save bandwidth in audio-only mode'
      : 'Play audio without downloading the video track';
    container.classList.toggle('player-audio-only', !!state.active);
    if (window._updateQualityState) window._updateQualityState();
  }
  audioOnlyRow.button.setAttribute('aria-pressed', audioOnlyEnabled ? 'true' : 'false');
  audioOnlyRow.button.title = 'Play audio without downloading the video track';
  audioOnlyRow.button.addEventListener('click', function () {
    if (audioOnlyTransitionPending || !player.setAudioOnly) return;
    audioOnlyEnabled = !audioOnlyEnabled;
    persistAudioOnlyPreference(audioOnlyEnabled);
    syncAudioOnlyState({ enabled: audioOnlyEnabled, active: false, supported: null });
    audioOnlyTransitionPending = true;
    Promise.resolve(player.setAudioOnly(audioOnlyEnabled)).then(function (state) {
      persistAudioOnlyPreference(!!state.enabled);
      syncAudioOnlyState(state);
    }).catch(function (err) {
      var state = err && err.audioOnlyState ? err.audioOnlyState : currentAudioOnlyState();
      persistAudioOnlyPreference(!!state.enabled);
      syncAudioOnlyState(state);
    }).then(function () {
      audioOnlyTransitionPending = false;
    });
  });
  function onAudioOnlyChanged(event) {
    syncAudioOnlyState(event && event.detail ? event.detail : currentAudioOnlyState());
  }
  if (player.addEventListener) {
    player.addEventListener('audioonlychanged', onAudioOnlyChanged);
    player.addEventListener('loaded', onAudioOnlyChanged);
    addPlayerCleanup(function () {
      player.removeEventListener('audioonlychanged', onAudioOnlyChanged);
      player.removeEventListener('loaded', onAudioOnlyChanged);
    });
  }
  overflowMenu.appendChild(audioOnlyRow.button);

  // Download row
  var downloadRow = makeOverflowRow(menuIconPaths.download, 'Download', '', false);
  downloadRow.button.id = 'download-btn';
  overflowMenu.appendChild(downloadRow.button);

  container.appendChild(overflowMenu);

  // --- Quality submenu ---
  var qualityMenu = document.createElement('div');
  qualityMenu.className = 'player-quality-menu player-menu-hidden';
  container.appendChild(qualityMenu);

  // --- Rate submenu ---
  var rateMenu = document.createElement('div');
  rateMenu.className = 'player-rate-menu player-menu-hidden';
  container.appendChild(rateMenu);

  // --- Caption submenu ---
  var captionMenu = document.createElement('div');
  captionMenu.className = 'custom-caption-menu player-menu-hidden';
  // Back button
  var captionBackBtn = document.createElement('button');
  captionBackBtn.className = 'player-back-btn';
  var backSvg = document.createElementNS(SVG_NS, 'svg');
  backSvg.classList.add('material-svg-icon');
  backSvg.setAttribute('viewBox', '0 -960 960 960');
  var backPath = document.createElementNS(SVG_NS, 'path');
  backPath.setAttribute('d', 'M560-240 320-480l240-240 56 56-184 184 184 184-56 56Z');
  backSvg.appendChild(backPath);
  captionBackBtn.appendChild(backSvg);
  var captionBackSpan = document.createElement('span');
  captionBackSpan.textContent = 'Subtitles/CC';
  captionBackBtn.appendChild(captionBackSpan);
  captionBackBtn.addEventListener('click', function () {
    showPlayerMenu(overflowMenu);
  });
  captionMenu.appendChild(captionBackBtn);
  container.appendChild(captionMenu);

  var handoffPolicyMenu = document.createElement('div');
  handoffPolicyMenu.className = 'player-handoff-menu player-menu-hidden';
  var handoffBackBtn = document.createElement('button');
  handoffBackBtn.className = 'player-back-btn';
  handoffBackBtn.appendChild(makeMenuIcon('M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z'));
  var handoffBackSpan = document.createElement('span');
  handoffBackSpan.textContent = 'Seamless transitions';
  handoffBackBtn.appendChild(handoffBackSpan);
  handoffBackBtn.addEventListener('click', function () { showPlayerMenu(overflowMenu); });
  handoffPolicyMenu.appendChild(handoffBackBtn);
  var handoffPolicyOptions = [
    { value: 'auto', label: 'Auto (recommended)' },
    { value: 'always', label: 'Always seamless' },
    { value: 'never', label: 'Never preload' }
  ];
  function rebuildHandoffPolicyMenu() {
    var existing = handoffPolicyMenu.querySelectorAll('button:not(.player-back-btn)');
    for (var i = 0; i < existing.length; i++) existing[i].remove();
    handoffPolicyOptions.forEach(function (option) {
      var button = document.createElement('button');
      var marker = makeMenuCheckmark();
      if (option.value !== queuePreferences.seamlessHandoffPolicy) marker.style.visibility = 'hidden';
      button.appendChild(marker);
      var label = document.createElement('span');
      label.textContent = option.label;
      button.appendChild(label);
      button.setAttribute('aria-pressed', option.value === queuePreferences.seamlessHandoffPolicy ? 'true' : 'false');
      button.addEventListener('click', function () {
        queuePreferences.setSeamlessHandoffPolicy(option.value);
        syncHandoffPolicyRow();
        rebuildHandoffPolicyMenu();
        if (queuePreferences.seamlessPlaybackHandoffAllowed()) getQueue()?.prepareCurrentQueueHead();
        else getQueue()?.abandonPlaybackHandoff();
        showPlayerMenu(overflowMenu);
      });
      handoffPolicyMenu.appendChild(button);
    });
  }
  rebuildHandoffPolicyMenu();
  container.appendChild(handoffPolicyMenu);

  // --- Menu navigation wiring ---

  // Helper to close all menus
  var allMenus = [overflowMenu, qualityMenu, rateMenu, captionMenu, handoffPolicyMenu];
  function isAnyMenuOpen() {
    for (var i = 0; i < allMenus.length; i++) {
      if (!allMenus[i].classList.contains('player-menu-hidden')) return true;
    }
    return false;
  }
  function syncPlayerMenuState() {
    var menuOpen = isAnyMenuOpen();
    container.classList.toggle('player-menu-open', menuOpen);
    var sponsorBlockControl = container.querySelector('#sponsorblock-control');
    var sponsorBlockPanel = container.querySelector('#sponsorblock-panel');
    if (sponsorBlockControl && sponsorBlockPanel) {
      sponsorBlockControl.setAttribute('aria-expanded',
        sponsorBlockPanel.classList.contains('player-menu-hidden') ? 'false' : 'true');
    }
    if (!menuOpen) return;
    if (hideTimer) {
      clearPlayerTimeout(hideTimer);
      hideTimer = 0;
    }
    controlsContainer.setAttribute('shown', '');
    container.classList.add('controls-visible');
    videoContainer.classList.remove('no-cursor');
  }
  function showPlayerMenu(menu) {
    for (var i = 0; i < allMenus.length; i++) allMenus[i].classList.add('player-menu-hidden');
    menu.classList.remove('player-menu-hidden');
    syncPlayerMenuState();
  }
  function closeAllMenus() {
    var wasOpen = isAnyMenuOpen();
    for (var i = 0; i < allMenus.length; i++) allMenus[i].classList.add('player-menu-hidden');
    syncPlayerMenuState();
    container.classList.remove('player-menu-open');
    // Dismissing a menu is itself player interaction. Keep the controls
    // visible for the normal inactivity window instead of hiding them
    // almost immediately after the menu closes.
    if (wasOpen) showControls();
  }

  settingsBtn.addEventListener('click', function () {
    if (!overflowMenu.classList.contains('player-menu-hidden')) {
      closeAllMenus();
    } else {
      showPlayerMenu(overflowMenu);
    }
  });

  // Browsers expose "Show controls" when their native context menu reaches
  // any <video>, even when the site supplies custom controls. YouTube owns
  // that interaction too; route it to this player's settings menu so the
  // browser cannot layer a second control bar over the standalone surface.
  function onPlayerContextMenu(e) {
    e.preventDefault();
    showControls();
    showPlayerMenu(overflowMenu);
  }
  listen(container, 'contextmenu', onPlayerContextMenu);


  qualityRow.button.addEventListener('click', function () {
    showPlayerMenu(qualityMenu);
  });

  speedRow.button.addEventListener('click', function () {
    showPlayerMenu(rateMenu);
  });

  captionRow.button.addEventListener('click', function () {
    showPlayerMenu(captionMenu);
    if (window._loadSubtitles) {
      window._loadSubtitles({ forceRefresh: player.getTextTracks().length === 0 });
    }
  });

  handoffPolicyRow.button.addEventListener('click', function () {
    rebuildHandoffPolicyMenu();
    showPlayerMenu(handoffPolicyMenu);
  });

  var handoffConnection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  function onHandoffConnectionChange() {
    if (queuePreferences.seamlessHandoffPolicy !== 'auto') return;
    syncHandoffPolicyRow();
    if (queuePreferences.seamlessPlaybackHandoffAllowed()) getQueue()?.prepareCurrentQueueHead();
    else getQueue()?.abandonPlaybackHandoff();
  }
  if (handoffConnection && handoffConnection.addEventListener) {
    handoffConnection.addEventListener('change', onHandoffConnectionChange);
    addPlayerCleanup(function () {
      handoffConnection.removeEventListener('change', onHandoffConnectionChange);
    });
  }

  // Menus behave as a popover layer. The first click elsewhere inside the
  // player dismisses the menu and must not fall through to play/pause,
  // seeking, fullscreen, or another underlying control.
  function onPlayerMenuDismissClick(e) {
    if (!isAnyMenuOpen()) return;
    for (var i = 0; i < allMenus.length; i++) {
      if (e.target.closest('.' + allMenus[i].className.split(' ')[0])) return;
    }
    // Explicit menu toggles manage their own close/switch behavior.
    if (e.target.closest('.player-settings-btn') || e.target.closest('.current-chapter')
      || e.target.closest('.sponsorblock-control')) return;
    closeAllMenus();
    e.preventDefault();
    e.stopPropagation();
  }
  listen(container, 'click', onPlayerMenuDismissClick, true);


  // Close menus on click outside
  function onPlayerDocumentClick(e) {
    if (!isAnyMenuOpen()) return;
    for (var i = 0; i < allMenus.length; i++) {
      if (e.target.closest('.' + allMenus[i].className.split(' ')[0])) return;
    }
    // These controls may have opened a menu earlier in this bubbling click.
    if (e.target.closest('.player-settings-btn') || e.target.closest('.current-chapter')
      || e.target.closest('.sponsorblock-control')) return;
    closeAllMenus();
  }
  document.addEventListener('click', onPlayerDocumentClick);
  addPlayerCleanup(function () {
    document.removeEventListener('click', onPlayerDocumentClick);
  });

  // --- Play/pause button ---
  function updatePlayIcon() {
    var svg = playBtn.querySelector('svg');
    if (!svg) return;
    var paths = video.ended ? ytIcons.REPLAY : (video.paused ? ytIcons.PLAY : ytIcons.PAUSE);
    var actionLabel = video.ended ? 'Replay' : (video.paused ? 'Play' : 'Pause');
    svg.setAttribute('viewBox', '0 0 36 36');
    _replaceSvgContent(svg, paths);
    playBtn.setAttribute('aria-label', actionLabel);
    playBtn.title = actionLabel;
  }
  playBtn.addEventListener('click', function () {
    if (video.paused) video.play();
    else video.pause();
  });
  listen(video, 'play', updatePlayIcon);
  listen(video, 'pause', updatePlayIcon);
  listen(video, 'ended', updatePlayIcon);
  // A seamless successor may already be playing before this page creates
  // its controls, so no new `play` event is guaranteed after attachment.
  // Reconcile immediately from the adopted media element's real state.
  updatePlayIcon();

  // --- Volume (persisted to localStorage) ---
  (function restoreVolume() {
    var saved = localStorage.getItem('player-volume');
    var savedMute = localStorage.getItem('player-muted-v2');
    if (saved !== null) video.volume = parseFloat(saved);
    if (savedMute === '1') video.muted = true;
    volBar.value = video.muted ? 0 : Math.round(video.volume * 100);
  })();
  function _persistVolume() {
    localStorage.setItem('player-volume', video.volume);
    localStorage.setItem('player-muted-v2', video.muted ? '1' : '0');
  }
  function updateMuteIcon() {
    var svg = muteBtn.querySelector('svg');
    if (!svg) return;
    var paths = (video.muted || video.volume === 0) ? ytIcons.VOLUME_MUTE : (video.volume > 0.5 ? ytIcons.VOLUME_HIGH : ytIcons.VOLUME);
    svg.setAttribute('viewBox', '0 0 36 36');
    _replaceSvgContent(svg, paths);
  }
  function updateVolFill() {
    var pct = volBar.value;
    volBar.style.background = 'linear-gradient(to right, #fff ' + pct + '%, rgba(255,255,255,0.3) ' + pct + '%)';
  }
  updateMuteIcon();
  updateVolFill();
  muteBtn.addEventListener('click', function () {
    video.muted = !video.muted;
  });
  listen(video, 'volumechange', function () {
    updateMuteIcon();
    volBar.value = video.muted ? 0 : Math.round(video.volume * 100);
    updateVolFill();
    _persistVolume();
  });
  volBar.addEventListener('input', function () {
    video.volume = volBar.value / 100;
    if (video.muted && volBar.value > 0) video.muted = false;
    updateVolFill();
  });

  // --- Playback speed (persisted to localStorage) ---
  (function restoreSpeed() {
    var saved = localStorage.getItem('player-speed');
    if (saved) video.playbackRate = parseFloat(saved) || 1;
  })();

  // --- Fullscreen ---
  function updateFsIcon() {
    var svg = fullscreenBtn.querySelector('svg');
    if (!svg) return;
    var isFs = document.fullscreenElement || document.webkitFullscreenElement;
    var vb = isFs ? ytIcons.EXIT_FULLSCREEN_VB : ytIcons.FULLSCREEN_VB;
    var paths = isFs ? ytIcons.EXIT_FULLSCREEN : ytIcons.FULLSCREEN;
    svg.setAttribute('viewBox', vb);
    _replaceSvgContent(svg, paths);
  }
  fullscreenBtn.addEventListener('click', function () {
    if (document.fullscreenElement) {
      var exitPromise = document.exitFullscreen();
      if (exitPromise && exitPromise.catch) exitPromise.catch(function () {});
    } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    } else if (container.requestFullscreen) {
      var reqPromise = container.requestFullscreen();
      if (reqPromise && reqPromise.catch) reqPromise.catch(function () {});
    } else if (container.webkitRequestFullscreen) {
      container.webkitRequestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  });
  document.addEventListener('fullscreenchange', updateFsIcon);
  document.addEventListener('webkitfullscreenchange', updateFsIcon);
  addPlayerCleanup(function () {
    document.removeEventListener('fullscreenchange', updateFsIcon);
    document.removeEventListener('webkitfullscreenchange', updateFsIcon);
  });

  // --- Controls auto-hide ---
  var hideTimer = 0;
  var controlsPinnedByScrub = false;
  var touchStartedOnVideo = false;
  var touchControlsWereHidden = false;
  var lastTouchTimestamp = 0;
  function isControlSurfaceTarget(target) {
    return !!(target && target.closest && (
      target.closest('button')
      || target.closest('.player-controls-bar')
      || target.closest('.player-seek-bar-container')
      || target.closest('.player-overflow-menu')
      || target.closest('.player-quality-menu')
      || target.closest('.player-rate-menu')
      || target.closest('.player-handoff-menu')
      || target.closest('.custom-caption-menu')
      || target.closest('.player-chapter-menu')
      || target.closest('.sponsorblock-panel')
      || target.closest('.sponsorblock-notice')
    ));
  }
  function showControls() {
    controlsContainer.setAttribute('shown', '');
    container.classList.add('controls-visible');
    videoContainer.classList.remove('no-cursor');
    if (hideTimer) clearPlayerTimeout(hideTimer);
    if (!video.paused && !isAnyMenuOpen() && !controlsPinnedByScrub) {
      hideTimer = setPlayerTimeout(function () {
        hideTimer = 0;
        hideControls();
      }, 3000);
    }
  }
  function hideControls() {
    if (video.paused || isAnyMenuOpen() || controlsPinnedByScrub) return;
    controlsContainer.removeAttribute('shown');
    container.classList.remove('controls-visible');
    videoContainer.classList.add('no-cursor');
  }
  function setScrubbing(active) {
    controlsPinnedByScrub = !!active;
    if (controlsPinnedByScrub) {
      if (hideTimer) {
        clearPlayerTimeout(hideTimer);
        hideTimer = 0;
      }
      showControls();
    } else {
      showControls();
    }
  }

  function showControlsFromPointer() {
    if (Date.now() - lastTouchTimestamp < 700) return;
    showControls();
  }
  listen(container, 'mousemove', showControlsFromPointer);
  listen(container, 'mouseenter', showControlsFromPointer);
  listen(container, 'touchstart', function (e) {
    lastTouchTimestamp = Date.now();
    if (isControlSurfaceTarget(e.target)) {
      touchStartedOnVideo = false;
      showControls();
      return;
    }
    if (isAnyMenuOpen()) {
      touchStartedOnVideo = false;
      return;
    }
    touchStartedOnVideo = true;
    touchControlsWereHidden = !controlsContainer.hasAttribute('shown');
    if (touchControlsWereHidden) showControls();
  }, { passive: true });
  listen(container, 'touchmove', function () {
    touchStartedOnVideo = false;
  }, { passive: true });
  listen(container, 'mouseleave', function () {
    if (!video.paused) {
      if (hideTimer) {
        clearPlayerTimeout(hideTimer);
        hideTimer = 0;
      }
      hideControls();
    }
  });
  listen(video, 'play', function () {
    showControls();
  });
  listen(video, 'pause', function () {
    showControls();
  });

  // Toggle paused class so CSS can prevent cursor hiding when paused
  function updatePausedClass() {
    videoContainer.classList.toggle('video-paused', video.paused);
  }
  listen(video, 'play', updatePausedClass);
  listen(video, 'pause', updatePausedClass);
  updatePausedClass();

  // --- Flash feedback ---
  var playSvg = '<svg viewBox="0 0 36 36" width="36" height="36">' + ytIcons.PLAY + '</svg>';
  var pauseSvg = '<svg viewBox="0 0 36 36" width="36" height="36">' + ytIcons.PAUSE + '</svg>';
  function showFlash(svg) {
    flash.innerHTML = svg;
    flash.classList.remove('flash-anim');
    void flash.offsetWidth;
    flash.classList.add('flash-anim');
  }
  videoContainer.addEventListener('click', function (e) {
    if (!container.classList.contains('player-ready')) return;
    if (isControlSurfaceTarget(e.target)) return;
    var isTouchTap = touchStartedOnVideo && (Date.now() - lastTouchTimestamp) < 700;
    touchStartedOnVideo = false;
    if (isTouchTap) {
      if (touchControlsWereHidden) return;
      if (!video.paused) {
        if (hideTimer) {
          clearPlayerTimeout(hideTimer);
          hideTimer = 0;
        }
        hideControls();
        return;
      }
      video.play();
      showFlash(playSvg);
      return;
    }
    if (video.paused) {
      video.play();
      showFlash(playSvg);
    } else {
      video.pause();
      showFlash(pauseSvg);
    }
  });

  function installMenus() {
    installQualitySettings({
      qualityMenu, qualityRow, settingsBtn, overflowMenu, showPlayerMenu, player, video, engine,
      listen, addPlayerCleanup, setPlayerGlobal
    });
    installRateSettings({ rateMenu, speedRow, overflowMenu, showPlayerMenu, player, video, listen });
  }

  function bindKeyboard(timeline) {
    // --- Keyboard shortcuts ---
    function onKeydown(e) {
      var active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
        && String(e.key || '').toLowerCase() === 'n') {
        if (getQueue()?.advanceQueueHead()) e.preventDefault();
        return;
      }
      switch (e.key) {
        case ' ':
        case 'k':
          e.preventDefault();
          if (video.paused) { video.play(); showFlash(playSvg); }
          else { video.pause(); showFlash(pauseSvg); }
          break;
        case 'ArrowLeft':
        case 'j':
          e.preventDefault();
          playerSeekTo(Math.max(0, (engine.recovering ? engine.lastGoodTime : video.currentTime) - 5), { resumeEnded: true });
          break;
        case 'ArrowRight':
        case 'l':
          e.preventDefault();
          playerSeekTo(Math.min(video.duration || Infinity, (engine.recovering ? engine.lastGoodTime : video.currentTime) + 5));
          break;
        case 'ArrowUp':
          e.preventDefault();
          video.volume = Math.min(1, video.volume + 0.05);
          break;
        case 'ArrowDown':
          e.preventDefault();
          video.volume = Math.max(0, video.volume - 0.05);
          break;
        case 'f':
          if (document.fullscreenElement) document.exitFullscreen();
          else container.requestFullscreen();
          break;
        case 'm':
          video.muted = !video.muted;
          break;
        case 'c':
          // The button lazily loads the subtitle list on first use.
          ccBtn.click();
          break;
        case '>':
          e.preventDefault();
          safePlayerCall(function () {
            if (player.setPlaybackRate) player.setPlaybackRate((player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate) + 0.25);
            else {
              var nextRate = Math.min(2, video.playbackRate + 0.25);
              video.playbackRate = nextRate;
            }
          });
          break;
        case '<':
          e.preventDefault();
          safePlayerCall(function () {
            if (player.setPlaybackRate) player.setPlaybackRate((player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate) - 0.25);
            else {
              var previousRate = Math.max(0.25, video.playbackRate - 0.25);
              video.playbackRate = previousRate;
            }
          });
          break;
        case 'p':
          // Picture-in-Picture toggle
          if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(function () {});
          } else if (video.requestPictureInPicture) {
            video.requestPictureInPicture().catch(function () {});
          }
          break;
        case '0': case '1': case '2': case '3': case '4':
        case '5': case '6': case '7': case '8': case '9':
          e.preventDefault();
          var pct = parseInt(e.key) / 10;
          var dur = video.duration || 0;
          if (dur && !timeline.isLive()) {
            playerSeekTo(dur * pct);
          }
          break;
      }
    }
    // Clean up previous player's global listeners before adding new ones
    if (window._playerKeydown) {
      document.removeEventListener('keydown', window._playerKeydown);
    }
    document.addEventListener('keydown', onKeydown);
    setPlayerGlobal('_playerKeydown', onKeydown);
    addPlayerCleanup(function () {
      document.removeEventListener('keydown', onKeydown);
      if (window._playerKeydown === onKeydown) setPlayerGlobal('_playerKeydown', null);
    });
  }

  return {
    nextBtn,
    downloadButton: downloadRow.button,
    captions: { captionOverlay, captionMenu, captionState: _captionOverflowStateSpan, updateCcVisual: captionButton.updateCcVisual },
    isAudioOnly: () => audioOnlyEnabled,
    installMenus,
    bindKeyboard,
    mountTimeline(node) { controlsContainer.insertBefore(node, controlsBar); },
    addMenu(menu) {
      container.appendChild(menu);
      allMenus.push(menu);
    },
    showPlayerMenu,
    closeAllMenus,
    showControls,
    setScrubbing,
    addBeforeCaptions(node) { rightPill.insertBefore(node, ccBtn); },
    addBeforeSpacer(node) { controlsBar.insertBefore(node, spacer); },
    addChapterIndicator(node) { controlsBar.insertBefore(node, timeDisplay.nextSibling); },
    timeDisplay
  };
}
