import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// The tests use the compiled build (npm run build), because Node's type stripping
// cannot run TypeScript parameter properties.
import {
    CipherState,
    NoiseKKpsk2Responder,
    X25519KeyPair,
    b64urlDecode,
    b64urlEncode,
} from '../../build/lib/sendspin/noise.js';
import { SendspinTimeFilter } from '../../build/lib/sendspin/timeFilter.js';
import { encodePairingToken, pskIdFor } from '../../build/lib/sendspin/client.js';

// Generated with the python "noiseprotocol" package (initiator = server, responder = client),
// all keys fixed: sha256('server static'), sha256('client static'), sha256('psk'), ...
const VECTOR = {
    serverPriv: '961dcc9360ea05800a0e76c414ba830e612661841ddce84c7e13c0f4aaa5e806',
    clientPriv: 'aefec962fe71cb8592d7a16a533c8292eb6f01ac8513fb84f497caea54a66257',
    psk: '233edfa58c84847712e911572533907dc46771c2af022cea0766b422d44f31e5',
    clientEphemeral: '9f105b2f779418ff0ed1770cbb37213edbf11e5b4f2a02db6fb05d8596f35cfd',
    prologue: '7b2274797065223a22636c69656e742f696e6974227d7b2274797065223a227365727665722f696e6974227d',
    msg1: '748664a459a892040b0936b4eb5b7156a6de62924b545a160a0e28479d0e0907a7ef98ce1c0ed6237db80f9acc29fef29b936c2e610d8ba77db4684947dd3f1003224aa0fc1962257956006f5688903fba78',
    msg2: 'b470ad366b390120d4de0fb51689ba4be2f5afec4f3a069bb856f6afdec2d65c0efead40c2608cfb1be84090271b56a8d69ceb33fb9d5320ae25f3',
    hash: 'db83b5d97a6cc7e84b5c65cfd70a624892dc8e3e82bb059b7144be2083cb0dcf',
    serverToClient: '4b7aab939d56a7bbe4b0eeba0f8c5e913c6a843f4d218223991ecb8f',
    clientToServer: '9797aefa70de759c232c9617e3c92384266b349f71a2cbde1208eeb8',
};

const hex = (value: string): Buffer => Buffer.from(value, 'hex');

describe('Noise KKpsk2 responder', () => {
    it('matches the python noiseprotocol test vector', () => {
        const server = X25519KeyPair.fromPrivateKey(hex(VECTOR.serverPriv));
        const client = X25519KeyPair.fromPrivateKey(hex(VECTOR.clientPriv));
        const ephemeral = X25519KeyPair.fromPrivateKey(hex(VECTOR.clientEphemeral));
        const hs = new NoiseKKpsk2Responder(client, server.publicKey, hex(VECTOR.prologue), ephemeral);

        const payload1 = hs.readMessage1(hex(VECTOR.msg1));
        assert.equal(payload1.toString(), '{"psk_id":"x","psk_category":"sn"}');

        const { message, transport } = hs.writeMessage2(hex(VECTOR.psk), Buffer.from('{"ok":true}'));
        assert.equal(message.toString('hex'), VECTOR.msg2);
        assert.equal(transport.handshakeHash.toString('hex'), VECTOR.hash);

        assert.equal(transport.receive.decrypt(hex(VECTOR.serverToClient)).toString(), 'hello client');
        assert.equal(transport.send.encrypt(Buffer.from('hello server')).toString('hex'), VECTOR.clientToServer);
    });

    it('rejects a wrong prologue', () => {
        const server = X25519KeyPair.fromPrivateKey(hex(VECTOR.serverPriv));
        const client = X25519KeyPair.fromPrivateKey(hex(VECTOR.clientPriv));
        const hs = new NoiseKKpsk2Responder(client, server.publicKey, Buffer.from('other prologue'));
        assert.throws(() => hs.readMessage1(hex(VECTOR.msg1)));
    });

    it('cipher states round-trip and detect tampering', () => {
        const key = createHash('sha256').update('key').digest();
        const a = new CipherState();
        const b = new CipherState();
        a.initializeKey(key);
        b.initializeKey(key);
        const c1 = a.encrypt(Buffer.from('one'));
        const c2 = a.encrypt(Buffer.from('two'));
        assert.equal(b.decrypt(c1).toString(), 'one');
        const tampered = Buffer.from(c2);
        tampered[0] ^= 1;
        assert.throws(() => b.decrypt(tampered));
    });

    it('base64url round-trips', () => {
        const data = Buffer.from([0xfb, 0xff, 0x00, 0x10, 0x3e]);
        const text = b64urlEncode(data);
        assert.doesNotMatch(text, /[+/=]/);
        assert.deepEqual(b64urlDecode(text), data);
    });
});

describe('Sendspin pairing', () => {
    it('encodes the pairing token', () => {
        const pub = Buffer.alloc(32, 0x11);
        const psk = Buffer.alloc(32, 0x22);
        const token = encodePairingToken(pub, psk);
        assert.match(token, /^SP:0[A-Z3-79]+$/);
        // 64 bytes = 512 bits -> 103 base32 characters (no padding)
        assert.equal(token.length, 4 + 103);
        // decode again ('9' stands for '2')
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
        let bits = 0;
        let value = 0;
        const bytes: number[] = [];
        for (const ch of token.slice(4).replace(/9/g, '2')) {
            value = (value << 5) | alphabet.indexOf(ch);
            bits += 5;
            if (bits >= 8) {
                bytes.push((value >>> (bits - 8)) & 0xff);
                bits -= 8;
            }
        }
        assert.deepEqual(Buffer.from(bytes), Buffer.concat([pub, psk]));
    });

    it('derives the psk_id', () => {
        const psk = Buffer.alloc(32, 1);
        const expected = createHash('sha256').update('sendspin-psk-id-v1').update(psk).digest();
        assert.equal(pskIdFor(psk), b64urlEncode(expected));
    });
});

describe('Sendspin time filter', () => {
    it('converges to a constant offset', () => {
        const filter = new SendspinTimeFilter();
        const offset = 123_456_789;
        let t = 1_000_000;
        for (let i = 0; i < 30; i++) {
            const jitter = (i % 2 ? 1 : -1) * 300;
            filter.update(offset + jitter, 2000, t);
            t += 1_000_000;
        }
        assert.ok(filter.isSynchronized);
        const server = filter.computeServerTime(t);
        assert.ok(Math.abs(server - (t + offset)) < 1000, `offset error ${server - (t + offset)} µs`);
        const back = filter.computeClientTime(server);
        assert.ok(Math.abs(back - t) <= 2, `round trip error ${back - t} µs`);
    });

    it('follows a clock drift', () => {
        const filter = new SendspinTimeFilter();
        const drift = 50e-6; // 50 ppm
        let t = 1_000_000;
        for (let i = 0; i < 60; i++) {
            filter.update(1000 + t * drift, 1000, t);
            t += 2_000_000;
        }
        const predicted = filter.computeServerTime(t + 10_000_000);
        const expected = t + 10_000_000 + 1000 + (t + 10_000_000) * drift;
        assert.ok(Math.abs(predicted - expected) < 2000, `drift error ${predicted - expected} µs`);
    });
});
