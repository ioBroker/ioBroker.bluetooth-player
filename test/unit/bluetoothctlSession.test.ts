import assert from 'node:assert/strict';
import path from 'node:path';

import { BluetoothctlSession } from '../../build/lib/bluetooth.js';

const FAKE = path.join(process.cwd(), 'test', 'fixtures', 'fake-bluetoothctl.cjs');
const MAC = 'AA:BB:CC:DD:EE:FF';
const log = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
};

describe('bluetoothctl session', function () {
    this.timeout(10_000);

    it('discovers, answers the agent and pairs', async () => {
        const session = new BluetoothctlSession(process.execPath, [FAKE], log as any);
        try {
            assert.ok(await session.waitFor(/Agent registered/, 3000, 0), 'started');
            session.send(`select 2C:CF:67:13:96:02`);
            const mark = session.mark;
            session.send('scan on');
            const seen = await session.waitFor(new RegExp(`\\[(?:NEW|CHG)\\] Device ${MAC}`, 'i'), 3000, mark);
            assert.ok(seen, `device seen although the colour code was split: ${JSON.stringify(session.text)}`);
            session.send('scan off');
            assert.ok(await session.waitFor(/Discovery stopped/, 2000));
            const pairMark = session.mark;
            session.send(`pair ${MAC}`);
            const result = await session.waitFor(/Pairing successful|Failed to pair[^\n]*/i, 3000, pairMark);
            assert.equal(result?.[0], 'Pairing successful');
            assert.ok(!session.text.includes('\x1b'), 'no escape sequences in the text');
        } finally {
            await session.close();
        }
    });

    it('returns null on a timeout and after the end of the process', async () => {
        const session = new BluetoothctlSession(process.execPath, [FAKE], log as any);
        assert.equal(await session.waitFor(/never printed/, 300), null);
        await session.close();
        assert.equal(await session.waitFor(/never printed/, 3000), null);
        session.send('ignored after the end');
    });

    it('does not crash when the program is missing', async () => {
        const session = new BluetoothctlSession('bluetoothctl-does-not-exist', [], log as any);
        assert.equal(await session.waitFor(/Agent registered/, 2000, 0), null);
        await session.close();
    });
});
