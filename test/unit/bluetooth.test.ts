import assert from 'node:assert/strict';

import { deviceFromProperties } from '../../build/lib/bluetooth.js';

const v = (type: string, data: unknown): { type: string; data: unknown } => ({ type, data });

describe('bluetooth: devices from D-Bus properties', () => {
    it('recognises a speaker by the A2DP sink UUID', () => {
        const device = deviceFromProperties({
            Address: v('s', 'aa:bb:cc:dd:ee:ff'),
            Alias: v('s', 'JBL Flip 5'),
            Paired: v('b', true),
            Trusted: v('b', true),
            Connected: v('b', false),
            Class: v('u', 0x240414),
            UUIDs: v('as', ['0000110b-0000-1000-8000-00805f9b34fb']),
            Icon: v('s', 'audio-speakers'),
            RSSI: v('n', -60),
        });
        const { icon, ...rest } = device!;
        assert.equal(icon, 'audio-speakers');
        assert.deepEqual(rest, {
            mac: 'AA:BB:CC:DD:EE:FF',
            name: 'JBL Flip 5',
            paired: true,
            trusted: true,
            connected: false,
            audioSink: true,
            classic: true,
            rssi: -60,
        });
    });

    it('recognises an unpaired speaker by its class of device only', () => {
        const device = deviceFromProperties({
            Address: v('s', '11:22:33:44:55:66'),
            Class: v('u', 0x240404), // audio service bit, major class audio/video
        });
        assert.equal(device?.audioSink, true);
        assert.equal(device?.classic, true);
        assert.equal(device?.name, '11:22:33:44:55:66');
    });

    it('treats a BLE sensor (no class) as no speaker', () => {
        const device = deviceFromProperties({
            Address: v('s', 'D7:AE:2D:0A:6E:5A'),
            Name: v('s', 'Pro Check'),
            RSSI: v('n', -80),
        });
        assert.equal(device?.audioSink, false);
        assert.equal(device?.classic, false);
    });

    it('ignores objects without a valid address', () => {
        assert.equal(deviceFromProperties({ Address: v('s', 'nope') }), null);
    });
});
