import assert from 'node:assert/strict';

import { hasCustom, planDeletion } from '../../build/lib/cleanup.js';

const ROOT = 'bluetooth-player.0.speakers.AABBCCDDEEFF';

describe('Deletion of objects', () => {
    it('knows settings of other adapters', () => {
        assert.equal(hasCustom({ common: { custom: { 'history.0': { enabled: true } } } }), true);
        assert.equal(hasCustom({ common: { custom: { 'history.0': null } } }), false);
        assert.equal(hasCustom({ common: { custom: {} } }), false);
        assert.equal(hasCustom({ common: {} }), false);
        assert.equal(hasCustom(null), false);
    });

    it('deletes the whole tree at once without settings of other adapters', () => {
        const plan = planDeletion(ROOT, {
            [ROOT]: { common: {} },
            [`${ROOT}.volume`]: { common: {} },
            [`${ROOT}.sendspin`]: { common: {} },
            [`${ROOT}.sendspin.connected`]: { common: { custom: { 'history.0': null } } },
        });
        assert.deepEqual(plan, { all: true, remove: [], kept: [] });
    });

    it('keeps the states with settings of other adapters and the objects above them', () => {
        const plan = planDeletion(ROOT, {
            [ROOT]: { common: {} },
            [`${ROOT}.volume`]: { common: {} },
            [`${ROOT}.title`]: { common: { custom: { 'influxdb.0': { enabled: true } } } },
            [`${ROOT}.sendspin`]: { common: {} },
            [`${ROOT}.sendspin.connected`]: { common: { custom: { 'history.0': { enabled: true } } } },
            [`${ROOT}.sendspin.server`]: { common: {} },
        });
        assert.equal(plan.all, false);
        assert.deepEqual(plan.kept.sort(), [`${ROOT}.sendspin.connected`, `${ROOT}.title`]);
        assert.deepEqual(plan.remove.sort(), [`${ROOT}.sendspin.server`, `${ROOT}.volume`]);
    });

    it('does not keep objects above the deleted one', () => {
        const plan = planDeletion(`${ROOT}.sendspin`, {
            [`${ROOT}.sendspin`]: { common: {} },
            [`${ROOT}.sendspin.connected`]: { common: { custom: { 'sql.0': { enabled: true } } } },
            [`${ROOT}.sendspin.group`]: { common: {} },
        });
        assert.deepEqual(plan, {
            all: false,
            remove: [`${ROOT}.sendspin.group`],
            kept: [`${ROOT}.sendspin.connected`],
        });
    });
});
