import path from 'node:path';
import { tests } from '@iobroker/testing';

// Starts the adapter in a temporary js-controller and checks that it runs and does not crash.
// Like testPackageFiles.ts this is loaded by mocha via Node's native TypeScript type-stripping.
//
// io-package.json allows only Linux (BlueZ): js-controller adds no instance on Windows and macOS
// ("Adapter does not support current os"), so the integration test runs on Linux only. The unit tests run on all
// systems.
if (process.platform === 'linux') {
    tests.integration(path.join(import.meta.dirname, '..'));
} else {
    describe('Adapter integration tests', () => {
        it.skip(`needs Linux (common.os of io-package.json), not ${process.platform}`, () => undefined);
    });
}
