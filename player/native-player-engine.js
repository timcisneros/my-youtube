/**
 * Native playback entry point for the watch and embed classic scripts.
 * Preserve the browser adapter and test hooks used by the existing runtime.
 */
'use strict';

import { PlayerEngine } from './native-engine/engine.js';
import { installNativePlayerTestHooks } from './native-engine/test-hooks.js';

window.PlayerEngine = PlayerEngine;
installNativePlayerTestHooks();
