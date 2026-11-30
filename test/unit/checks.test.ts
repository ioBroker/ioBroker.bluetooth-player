import assert from 'node:assert/strict';

import { AIRPLAY_UDP_RANGE, airplayUdpPorts } from '../../build/lib/airplay.js';
import { hasBluealsaA2dp } from '../../build/lib/checks.js';
import { TEST_FORMAT, testChime } from '../../build/lib/testTone.js';

describe('Test sound', () => {
    const pcm = testChime(TEST_FORMAT);
    const frames = pcm.length / (TEST_FORMAT.channels * 2);
    const sample = (frame: number): number => pcm.readInt16LE(frame * TEST_FORMAT.channels * 2);

    it('is about 2.5 s of 48 kHz stereo', () => {
        assert.equal(pcm.length % 4, 0);
        const seconds = frames / TEST_FORMAT.sampleRate;
        assert.ok(seconds > 2 && seconds < 3, `${seconds} s`);
    });

    it('starts with silence and is loud enough, but does not clip', () => {
        for (let f = 0; f < 0.35 * TEST_FORMAT.sampleRate; f++) {
            assert.equal(sample(f), 0);
        }
        let peak = 0;
        for (let f = 0; f < frames; f++) {
            peak = Math.max(peak, Math.abs(sample(f)));
        }
        assert.ok(peak > 5000, `peak ${peak}`);
        assert.ok(peak < 32000, `peak ${peak}`);
    });

    it('has the same signal on both channels', () => {
        for (let f = 0; f < frames; f += 997) {
            assert.equal(pcm.readInt16LE(f * 4), pcm.readInt16LE(f * 4 + 2));
        }
    });
});

describe('bluez-alsa outputs', () => {
    const listing = [
        'bluealsa:DEV=AA:BB:CC:DD:EE:FF,PROFILE=a2dp,SRV=org.bluealsa',
        '    Poly Sync 20-M, trusted audio-card, playback',
        '    A2DP (SBC): S16_LE 2 channels 48000 Hz',
        'bluealsa:SRV=org.bluealsa,DEV=11:22:33:44:55:66,PROFILE=sco',
        '    Headset, trusted audio-headset, playback',
    ].join('\n');

    it('finds the A2DP output of a speaker, in any order of the fields', () => {
        assert.equal(hasBluealsaA2dp(listing, 'aa:bb:cc:dd:ee:ff'), true);
        assert.equal(
            hasBluealsaA2dp('bluealsa:SRV=org.bluealsa,PROFILE=a2dp,DEV=AA:BB:CC:DD:EE:FF', 'AA:BB:CC:DD:EE:FF'),
            true,
        );
    });

    it('ignores other profiles and other devices', () => {
        assert.equal(hasBluealsaA2dp(listing, '11:22:33:44:55:66'), false);
        assert.equal(hasBluealsaA2dp(listing, '00:11:22:33:44:55'), false);
    });
});

describe('AirPlay UDP ports', () => {
    it('gives every receiver its own range', () => {
        const first = airplayUdpPorts(0);
        const second = airplayUdpPorts(1);
        assert.equal(first.length, AIRPLAY_UDP_RANGE);
        assert.equal(first[0], 6001);
        assert.equal(second[0], first[first.length - 1] + 1);
    });
});
