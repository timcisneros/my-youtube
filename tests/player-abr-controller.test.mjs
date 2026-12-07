import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, it } from 'node:test';

function loadController(downlink = 0) {
  const context = vm.createContext({ navigator: { connection: { downlink } } });
  context.globalThis = context;
  vm.runInContext(readFileSync(new URL('../public/player-abr-controller.js', import.meta.url), 'utf8'), context);
  return context.PlayerAbrController;
}

describe('shared adaptive bitrate controller', () => {
  it('uses duration-weighted samples shared by DASH and HLS providers', () => {
    const controller = loadController();
    const state = {};
    assert.equal(controller.recordBandwidthSample(state, 125_000, 1_000), true);
    assert.equal(state.bandwidthSamples, 1);
    assert.ok(Math.abs(state.bandwidth - 1_000_000) < 1);
    assert.equal(controller.recordBandwidthSample(state, 0, 1_000), false);
  });

  it('uses the supplied bandwidth settings before the first sample', () => {
    const controller = loadController(8);
    const state = { bandwidthSamples: 0 };
    assert.equal(controller.effectiveBandwidthEstimate(state), 8_000_000);
    assert.equal(controller.effectiveBandwidthEstimate(state, {
      useNetworkInformation: false,
      defaultBandwidthEstimate: 600_000,
    }), 600_000);
  });

  it('blocks terminal VOD switches and unsafe live upgrades', () => {
    const controller = loadController();
    const terminalVod = {
      duration: 100,
      video: { currentTime: 94 },
      segments: [{ start: 92, end: 96, duration: 4 }],
    };
    assert.equal(controller.automaticSwitchHasRunway(terminalVod), false);

    const live = {
      live: true,
      bandwidthSamples: 1,
      bandwidth: 8_000_000,
      bandwidthTtfbEstimate: 100,
      video: { currentTime: 20 },
      segments: [{ start: 20, end: 24, duration: 4 }],
    };
    assert.equal(controller.upgradeIsSafe(live, { bandwidth: 4_000_000, height: 1080 }, 5), false);
    assert.equal(controller.upgradeIsSafe(live, { bandwidth: 4_000_000, height: 720 }, 8), true);
  });
});
