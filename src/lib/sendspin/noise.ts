/**
 * Minimal Noise Protocol Framework implementation of `Noise_KKpsk2_25519_ChaChaPoly_SHA256`,
 * responder side only - which is what a Sendspin client is (the server is always the initiator).
 *
 *   KKpsk2:
 *     -> s
 *     <- s
 *     ...
 *     -> e, es, ss
 *     <- e, ee, se, psk
 *
 * Only node:crypto is used (X25519, ChaCha20-Poly1305, HMAC-SHA256).
 */
import crypto from 'node:crypto';

export const NOISE_PROTOCOL_NAME = 'Noise_KKpsk2_25519_ChaChaPoly_SHA256';
export const NOISE_SUITE = '25519_ChaChaPoly_SHA256';

const DHLEN = 32;
const HASHLEN = 32;
const TAGLEN = 16;
/** Noise transport messages are limited to 65535 bytes, including the 16-byte AEAD tag. */
export const MAX_TRANSPORT_PLAINTEXT = 65535 - TAGLEN;

/** DER prefixes that turn a raw 32-byte X25519 key into a PKCS#8 / SPKI structure for node:crypto. */
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export function b64urlEncode(data: Buffer): string {
    // Node's base64url encoding never adds padding
    return data.toString('base64url');
}

export function b64urlDecode(value: string): Buffer {
    return Buffer.from(value, 'base64url');
}

export function sha256(...parts: Buffer[]): Buffer {
    const hash = crypto.createHash('sha256');
    for (const part of parts) {
        hash.update(part);
    }
    return hash.digest();
}

function hmacSha256(key: Buffer, ...parts: Buffer[]): Buffer {
    const hmac = crypto.createHmac('sha256', key);
    for (const part of parts) {
        hmac.update(part);
    }
    return hmac.digest();
}

/** Noise HKDF with HMAC-SHA256: returns 2 or 3 outputs of HASHLEN bytes. */
function hkdf(chainingKey: Buffer, ikm: Buffer, outputs: 2 | 3): Buffer[] {
    const tempKey = hmacSha256(chainingKey, ikm);
    const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
    const out2 = hmacSha256(tempKey, out1, Buffer.from([0x02]));
    if (outputs === 2) {
        return [out1, out2];
    }
    const out3 = hmacSha256(tempKey, out2, Buffer.from([0x03]));
    return [out1, out2, out3];
}

/** A Curve25519 key pair (raw 32-byte keys). */
export class X25519KeyPair {
    public readonly privateKey: Buffer;
    public readonly publicKey: Buffer;
    private readonly keyObject: crypto.KeyObject;

    private constructor(privateKey: Buffer) {
        if (privateKey.length !== DHLEN) {
            throw new Error(`X25519 private key must be ${DHLEN} bytes`);
        }
        this.privateKey = Buffer.from(privateKey);
        this.keyObject = crypto.createPrivateKey({
            key: Buffer.concat([PKCS8_X25519_PREFIX, privateKey]),
            format: 'der',
            type: 'pkcs8',
        });
        const spki = crypto.createPublicKey(this.keyObject).export({ format: 'der', type: 'spki' });
        this.publicKey = Buffer.from(spki.subarray(spki.length - DHLEN));
    }

    static generate(): X25519KeyPair {
        const { privateKey } = crypto.generateKeyPairSync('x25519');
        const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
        return new X25519KeyPair(pkcs8.subarray(pkcs8.length - DHLEN));
    }

    static fromPrivateKey(privateKey: Buffer): X25519KeyPair {
        return new X25519KeyPair(privateKey);
    }

    /** X25519 Diffie-Hellman with a raw 32-byte remote public key. */
    dh(remotePublicKey: Buffer): Buffer {
        if (remotePublicKey.length !== DHLEN) {
            throw new Error(`X25519 public key must be ${DHLEN} bytes`);
        }
        const publicKey = crypto.createPublicKey({
            key: Buffer.concat([SPKI_X25519_PREFIX, remotePublicKey]),
            format: 'der',
            type: 'spki',
        });
        return crypto.diffieHellman({ privateKey: this.keyObject, publicKey });
    }
}

/** ChaChaPoly nonce: 32 bits of zeros followed by the 64-bit little-endian counter. */
function chachaNonce(n: bigint): Buffer {
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64LE(n, 4);
    return nonce;
}

function aeadEncrypt(key: Buffer, n: bigint, ad: Buffer, plaintext: Buffer): Buffer {
    const cipher = crypto.createCipheriv('chacha20-poly1305', key, chachaNonce(n), { authTagLength: TAGLEN });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    const body = cipher.update(plaintext);
    const final = cipher.final();
    return Buffer.concat([body, final, cipher.getAuthTag()]);
}

function aeadDecrypt(key: Buffer, n: bigint, ad: Buffer, ciphertext: Buffer): Buffer {
    if (ciphertext.length < TAGLEN) {
        throw new Error('Noise ciphertext shorter than the AEAD tag');
    }
    const decipher = crypto.createDecipheriv('chacha20-poly1305', key, chachaNonce(n), { authTagLength: TAGLEN });
    decipher.setAAD(ad, { plaintextLength: ciphertext.length - TAGLEN });
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
    const body = decipher.update(ciphertext.subarray(0, ciphertext.length - TAGLEN));
    // final() throws when the tag does not verify
    const final = decipher.final();
    return final.length ? Buffer.concat([body, final]) : body;
}

/** Noise CipherState. */
export class CipherState {
    private key: Buffer | null = null;
    private nonce = 0n;

    initializeKey(key: Buffer | null): void {
        this.key = key ? Buffer.from(key) : null;
        this.nonce = 0n;
    }

    hasKey(): boolean {
        return this.key !== null;
    }

    encryptWithAd(ad: Buffer, plaintext: Buffer): Buffer {
        if (!this.key) {
            return plaintext;
        }
        const ciphertext = aeadEncrypt(this.key, this.nonce, ad, plaintext);
        this.nonce++;
        return ciphertext;
    }

    decryptWithAd(ad: Buffer, ciphertext: Buffer): Buffer {
        if (!this.key) {
            return ciphertext;
        }
        // On an authentication failure the nonce is not incremented (Noise spec 5.1)
        const plaintext = aeadDecrypt(this.key, this.nonce, ad, ciphertext);
        this.nonce++;
        return plaintext;
    }

    /** Transport-mode encryption (empty associated data). */
    encrypt(plaintext: Buffer): Buffer {
        return this.encryptWithAd(Buffer.alloc(0), plaintext);
    }

    /** Transport-mode decryption (empty associated data). */
    decrypt(ciphertext: Buffer): Buffer {
        return this.decryptWithAd(Buffer.alloc(0), ciphertext);
    }
}

/** Noise SymmetricState. */
class SymmetricState {
    private chainingKey: Buffer;
    public hash: Buffer;
    private readonly cipher = new CipherState();

    constructor(protocolName: string) {
        const name = Buffer.from(protocolName, 'ascii');
        this.hash = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : sha256(name);
        this.chainingKey = Buffer.from(this.hash);
    }

    mixKey(ikm: Buffer): void {
        const [ck, tempKey] = hkdf(this.chainingKey, ikm, 2);
        this.chainingKey = ck;
        this.cipher.initializeKey(tempKey);
    }

    mixHash(data: Buffer): void {
        this.hash = sha256(this.hash, data);
    }

    mixKeyAndHash(ikm: Buffer): void {
        const [ck, tempHash, tempKey] = hkdf(this.chainingKey, ikm, 3);
        this.chainingKey = ck;
        this.mixHash(tempHash);
        this.cipher.initializeKey(tempKey);
    }

    encryptAndHash(plaintext: Buffer): Buffer {
        const ciphertext = this.cipher.encryptWithAd(this.hash, plaintext);
        this.mixHash(ciphertext);
        return ciphertext;
    }

    decryptAndHash(ciphertext: Buffer): Buffer {
        const plaintext = this.cipher.decryptWithAd(this.hash, ciphertext);
        this.mixHash(ciphertext);
        return plaintext;
    }

    split(): [CipherState, CipherState] {
        const [k1, k2] = hkdf(this.chainingKey, Buffer.alloc(0), 2);
        const c1 = new CipherState();
        c1.initializeKey(k1);
        const c2 = new CipherState();
        c2.initializeKey(k2);
        return [c1, c2];
    }
}

export interface NoiseTransport {
    /** Cipher for messages this side sends (responder -> initiator). */
    send: CipherState;
    /** Cipher for messages this side receives (initiator -> responder). */
    receive: CipherState;
    /** The final handshake hash `h`. */
    handshakeHash: Buffer;
}

/**
 * KKpsk2 responder. Usage:
 *   const hs = new NoiseKKpsk2Responder(localStatic, remoteStaticPub, prologue);
 *   const payload1 = hs.readMessage1(msg1);
 *   const { message, transport } = hs.writeMessage2(psk, payload2);
 */
export class NoiseKKpsk2Responder {
    private readonly state: SymmetricState;
    private remoteEphemeral: Buffer | null = null;
    private done = false;

    constructor(
        private readonly localStatic: X25519KeyPair,
        private readonly remoteStatic: Buffer,
        prologue: Buffer,
        /** Only for tests: a fixed ephemeral key */
        private readonly fixedEphemeral?: X25519KeyPair,
    ) {
        if (remoteStatic.length !== DHLEN) {
            throw new Error('Remote static key must be 32 bytes');
        }
        this.state = new SymmetricState(NOISE_PROTOCOL_NAME);
        this.state.mixHash(prologue);
        // Pre-messages: "-> s" (initiator = server) first, then "<- s" (responder = this client)
        this.state.mixHash(remoteStatic);
        this.state.mixHash(localStatic.publicKey);
    }

    /** Message 1: e, es, ss. Returns the decrypted payload. Throws on authentication failure. */
    readMessage1(message: Buffer): Buffer {
        if (this.remoteEphemeral) {
            throw new Error('Noise message 1 already read');
        }
        if (message.length < DHLEN + TAGLEN) {
            throw new Error('Noise message 1 too short');
        }
        const re = Buffer.from(message.subarray(0, DHLEN));
        this.remoteEphemeral = re;
        // e (PSK handshakes also mix the ephemeral into the key)
        this.state.mixHash(re);
        this.state.mixKey(re);
        // es = DH(initiator e, responder s)
        this.state.mixKey(this.localStatic.dh(re));
        // ss = DH(initiator s, responder s)
        this.state.mixKey(this.localStatic.dh(this.remoteStatic));
        return this.state.decryptAndHash(message.subarray(DHLEN));
    }

    /** Message 2: e, ee, se, psk. Returns the message and the transport ciphers. */
    writeMessage2(psk: Buffer, payload: Buffer): { message: Buffer; transport: NoiseTransport } {
        if (!this.remoteEphemeral || this.done) {
            throw new Error('Noise message 1 must be read before message 2');
        }
        if (psk.length !== 32) {
            throw new Error('PSK must be 32 bytes');
        }
        const e = this.fixedEphemeral || X25519KeyPair.generate();
        this.state.mixHash(e.publicKey);
        this.state.mixKey(e.publicKey);
        // ee
        this.state.mixKey(e.dh(this.remoteEphemeral));
        // se = DH(initiator s, responder e)
        this.state.mixKey(e.dh(this.remoteStatic));
        // psk
        this.state.mixKeyAndHash(psk);
        const ciphertext = this.state.encryptAndHash(payload);
        const [initiatorToResponder, responderToInitiator] = this.state.split();
        this.done = true;
        return {
            message: Buffer.concat([e.publicKey, ciphertext]),
            transport: {
                send: responderToInitiator,
                receive: initiatorToResponder,
                handshakeHash: Buffer.from(this.state.hash),
            },
        };
    }
}
