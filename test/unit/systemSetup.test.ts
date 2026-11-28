import assert from 'node:assert/strict';

import { dbusPolicy, requiredPackages } from '../../build/lib/systemSetup.js';

describe('System setup', () => {
    it('lists the packages of the chosen audio system', () => {
        assert.deepEqual(requiredPackages('bluealsa', false), [
            'bluez',
            'ffmpeg',
            'bluez-alsa-utils',
            'libasound2-plugin-bluez',
            'alsa-utils',
        ]);
        assert.deepEqual(requiredPackages('pulse', true), [
            'bluez',
            'ffmpeg',
            'pulseaudio-utils',
            'shairport-sync',
            'avahi-daemon',
        ]);
        assert.deepEqual(requiredPackages('custom', false), ['bluez', 'ffmpeg']);
    });

    it('creates a D-Bus policy for the ioBroker user', () => {
        const policy = dbusPolicy('iobroker');
        assert.match(policy, /^<!DOCTYPE busconfig/);
        assert.match(policy, /<policy user="iobroker">/);
        assert.match(policy, /<allow send_destination="org\.bluez"\/>/);
        assert.match(policy, /<allow send_destination="org\.bluealsa"\/>/);
        assert.match(policy, /<\/busconfig>\n$/);
    });
});
