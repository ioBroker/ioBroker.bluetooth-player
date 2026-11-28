/**
 * Access to BlueZ for discovering, pairing, trusting, connecting and disconnecting Bluetooth
 * speakers (A2DP sinks).
 *
 * Talks to bluetoothd over D-Bus with `busctl` (part of systemd), so that a specific controller
 * can be used when the host has several (e.g. one taken by a BLE gateway). Discovery runs in a
 * `bluetoothctl` session, because BlueZ stops a discovery as soon as its D-Bus client leaves.
 * Without `busctl` everything falls back to `bluetoothctl` with its default controller.
 */
import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';

import type { Logger } from './sendspin/types';
import { startTimeout, stopTimeout, sleep, type Timer } from './timers';

export interface BluetoothDevice {
    mac: string;
    name: string;
    paired: boolean;
    trusted: boolean;
    connected: boolean;
    /** Advertises the A2DP "Audio Sink" profile (or looks like an audio device) */
    audioSink: boolean;
    /** Classic Bluetooth (BR/EDR) device - speakers are; BLE sensors and beacons are not */
    classic: boolean;
    icon?: string;
    rssi?: number;
}

export interface BluetoothController {
    /** BD address ('' if unknown: controller not managed by BlueZ and no hciconfig) */
    mac: string;
    name: string;
    /** D-Bus object path, e.g. /org/bluez/hci0 ('' if not managed by BlueZ) */
    path: string;
    powered: boolean;
    /** The controller bluetoothctl uses by default */
    isDefault: boolean;
    /** Kernel name, e.g. hci0 */
    hci?: string;
    /** usb, serial (built-in UART), sdio, ... */
    bus?: string;
    /** Manufacturer / product of a USB dongle */
    product?: string;
    /** Managed by bluetoothd - false if another program holds it exclusively (HCI user channel) */
    inBluez: boolean;
}

interface Variant {
    type: string;
    data: unknown;
}
type ManagedObjects = Record<string, Record<string, Record<string, Variant>>>;

interface ExecResult {
    code: number;
    out: string;
    missing: boolean;
    /** killed after the timeout */
    timedOut: boolean;
}

const MAC_REGEX = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;?]*[A-Za-z]|\x01|\x02/g;
const A2DP_SINK_UUID = '0000110b';
/** How long the pairing looks for the speaker before it gives up */
const PAIR_SCAN_MS = 25_000;
const PAIR_TIMEOUT_MS = 60_000;

/** "Audio" major service class bit of the Class of Device */
const COD_AUDIO_SERVICE = 0x200000;
/** "Audio/Video" major device class */
const COD_MAJOR_AUDIO_VIDEO = 0x04;

export function normalizeMac(mac: string): string {
    const clean = (mac || '').trim().toUpperCase().replace(/-/g, ':');
    if (/^[0-9A-F]{12}$/.test(clean)) {
        return clean.match(/.{2}/g)!.join(':');
    }
    return clean;
}

export function isValidMac(mac: string): boolean {
    return MAC_REGEX.test(normalizeMac(mac));
}

function exec(binary: string, args: string[], timeoutMs: number): Promise<ExecResult> {
    return new Promise(resolve => {
        const child = execFile(
            binary,
            args,
            { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
            (error, stdout, stderr) => {
                const err = error as (Error & { code?: number | string }) | null;
                resolve({
                    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                    out: `${stdout || ''}${stderr || ''}`.replace(ANSI_REGEX, ''),
                    missing: err?.code === 'ENOENT',
                    timedOut: !!(err as { killed?: boolean } | null)?.killed,
                });
            },
        );
        child.stdin?.end();
    });
}

let containerName: string | undefined;

/** The container ioBroker runs in ("lxc", "docker", "podman", ...), or "" on a host or in a VM */
export function detectContainer(): string {
    if (containerName === undefined) {
        containerName = '';
        try {
            // systemd writes it when it runs in a container (Proxmox LXC: "lxc")
            containerName = readFileSync('/run/systemd/container', 'utf8').trim();
        } catch {
            // no systemd or no container
        }
        if (!containerName && existsSync('/.dockerenv')) {
            containerName = 'docker';
        } else if (!containerName && existsSync('/run/.containerenv')) {
            containerName = 'podman';
        }
    }
    return containerName;
}

/**
 * Why the system offers no Bluetooth controller at all, for the log, the checks and the settings
 *
 * @param t translator
 * @param short one line for the controller list of the settings
 */
export function noControllerReason(t: (en: string, de: string) => string, short = false): string {
    const container = detectContainer();
    if (container && short) {
        return t(
            `ioBroker runs in a container (${container}) without Bluetooth - see "Check system"`,
            `ioBroker läuft in einem Container (${container}) ohne Bluetooth – siehe „System prüfen“`,
        );
    }
    if (container) {
        // the kernel creates Bluetooth sockets only in the network namespace of the host (bt_sock_create)
        return t(
            `ioBroker runs in a container (${container}). Linux offers Bluetooth only in the network of the host itself: an LXC container (e.g. on Proxmox) has its own network and so no Bluetooth, even with the USB dongle passed through; a Docker container needs network_mode: host. Run ioBroker - or a second ioBroker host for this adapter - in a VM with the dongle passed through via USB, or on a device with Bluetooth such as a Raspberry Pi.`,
            `ioBroker läuft in einem Container (${container}). Linux stellt Bluetooth nur im Netzwerk des Hosts selbst bereit: Ein LXC-Container (z. B. unter Proxmox) hat ein eigenes Netzwerk und damit kein Bluetooth, auch nicht mit durchgereichtem USB-Dongle; ein Docker-Container braucht network_mode: host. ioBroker – oder einen zweiten ioBroker-Host für diesen Adapter – in einer VM mit per USB durchgereichtem Dongle betreiben oder auf einem Gerät mit Bluetooth wie einem Raspberry Pi.`,
        );
    }
    if (short) {
        return t(
            'no Bluetooth controller found - see "Check system"',
            'kein Bluetooth-Controller gefunden – siehe „System prüfen“',
        );
    }
    return t(
        'The system offers no Bluetooth controller: is the dongle plugged in (lsusb) and its driver loaded (lsmod | grep btusb)? In a VM the dongle must be passed through via USB.',
        'Das System stellt keinen Bluetooth-Controller bereit: Steckt der Dongle (lsusb) und ist sein Treiber geladen (lsmod | grep btusb)? In einer VM muss der Dongle per USB durchgereicht werden.',
    );
}

function variant<T>(props: Record<string, Variant> | undefined, name: string): T | undefined {
    const v = props?.[name];
    return v ? (v.data as T) : undefined;
}

/** Converts the D-Bus properties of an org.bluez.Device1 object */
export function deviceFromProperties(props: Record<string, Variant>): BluetoothDevice | null {
    const mac = normalizeMac(variant<string>(props, 'Address') || '');
    if (!isValidMac(mac)) {
        return null;
    }
    const uuids = variant<string[]>(props, 'UUIDs') || [];
    const icon = variant<string>(props, 'Icon');
    const cod = variant<number>(props, 'Class');
    const audioClass =
        typeof cod === 'number' && (!!(cod & COD_AUDIO_SERVICE) || ((cod >> 8) & 0x1f) === COD_MAJOR_AUDIO_VIDEO);
    return {
        mac,
        name: variant<string>(props, 'Alias') || variant<string>(props, 'Name') || mac,
        paired: !!variant<boolean>(props, 'Paired'),
        trusted: !!variant<boolean>(props, 'Trusted'),
        connected: !!variant<boolean>(props, 'Connected'),
        audioSink:
            uuids.some(u => u.toLowerCase().startsWith(A2DP_SINK_UUID)) || !!icon?.startsWith('audio-') || audioClass,
        classic: typeof cod === 'number',
        icon,
        rssi: variant<number>(props, 'RSSI'),
    };
}

export class Bluetooth {
    /** Serialises the operations that change the controller state */
    private queue: Promise<unknown> = Promise.resolve();
    private readonly knownNames = new Map<string, string>();
    private busctlMissing = false;
    private readonly controller: string;
    private readonly excluded = new Map<string, string>();
    private t: (en: string, de: string) => string = en => en;
    private dbusWarned = false;

    constructor(
        private readonly binary: string,
        private readonly log: Logger,
        /** MAC address of the controller to use, empty = the default controller */
        controller = '',
    ) {
        this.controller = isValidMac(controller) ? normalizeMac(controller) : '';
    }

    /** Language for the messages the user sees (pairing errors) */
    setTranslator(t: (en: string, de: string) => string): void {
        this.t = t;
    }

    private run(args: string[], timeoutMs = 20_000): Promise<string> {
        return exec(this.binary, args, timeoutMs).then(r => (r.missing ? `__ENOENT__ ${this.binary}` : r.out));
    }

    private serialized<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.queue.then(fn, fn);
        this.queue = next.catch(() => undefined);
        return next;
    }

    // ---------------- D-Bus ----------------

    private async busctl(args: string[], timeoutMs = 15_000): Promise<ExecResult> {
        const result = await exec('busctl', ['--system', ...args], timeoutMs);
        if (result.missing) {
            this.busctlMissing = true;
        }
        return result;
    }

    /** All BlueZ objects (controllers and devices), or null without busctl / bluetoothd */
    private async objects(): Promise<ManagedObjects | null> {
        if (this.busctlMissing) {
            return null;
        }
        const result = await this.busctl([
            '--json=short',
            'call',
            'org.bluez',
            '/',
            'org.freedesktop.DBus.ObjectManager',
            'GetManagedObjects',
        ]);
        if (result.code !== 0) {
            if (!result.missing) {
                const reason = result.timedOut
                    ? 'bluetoothd did not answer within 15 s'
                    : result.out.trim() || `busctl exit code ${result.code}`;
                this.warnDbus(`BlueZ D-Bus: ${reason}`);
            }
            return null;
        }
        try {
            const parsed = JSON.parse(result.out) as { data: ManagedObjects[] };
            return parsed.data[0] || {};
        } catch (e) {
            this.warnDbus(`Cannot parse the BlueZ objects: ${(e as Error).message}`);
            return null;
        }
    }

    private warnDbus(text: string): void {
        if (this.dbusWarned) {
            this.log.debug(text);
        } else {
            this.dbusWarned = true;
            this.log.warn(`${text} - falling back to bluetoothctl with its default controller`);
        }
    }

    private static controllersOf(objects: ManagedObjects): BluetoothController[] {
        const result: BluetoothController[] = [];
        for (const [objectPath, interfaces] of Object.entries(objects)) {
            const adapter = interfaces['org.bluez.Adapter1'];
            if (!adapter) {
                continue;
            }
            const mac = normalizeMac(variant<string>(adapter, 'Address') || '');
            result.push({
                mac,
                name:
                    variant<string>(adapter, 'Alias') ||
                    variant<string>(adapter, 'Name') ||
                    objectPath.split('/').pop()!,
                path: objectPath,
                powered: !!variant<boolean>(adapter, 'Powered'),
                isDefault: false,
                hci: objectPath.split('/').pop(),
                inBluez: true,
            });
        }
        // bluetoothctl takes the first controller (normally hci0)
        result.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
        if (result.length) {
            result[0].isDefault = true;
        }
        return result;
    }

    /** Controllers used by other programs (MAC address or hci name -> user) - never used by this instance */
    setExcluded(entries: Map<string, string>): void {
        this.excluded.clear();
        for (const [key, owner] of entries) {
            this.excluded.set(isValidMac(key) ? normalizeMac(key) : key.toLowerCase(), owner);
        }
    }

    /** The program that uses this controller, if another one does */
    usedBy(controller: { mac: string; hci?: string }): string | undefined {
        return (
            (controller.mac && this.excluded.get(controller.mac)) ||
            (controller.hci && this.excluded.get(controller.hci.toLowerCase())) ||
            undefined
        );
    }

    private selectController(objects: ManagedObjects): BluetoothController | null {
        const controllers = Bluetooth.controllersOf(objects);
        if (this.controller) {
            const configured = controllers.find(c => c.mac === this.controller);
            return configured && !this.usedBy(configured) ? configured : null;
        }
        return controllers.find(c => !this.usedBy(c)) || null;
    }

    private static devicePath(controller: BluetoothController, mac: string): string {
        return `${controller.path}/dev_${normalizeMac(mac).replace(/:/g, '_')}`;
    }

    /**
     * All Bluetooth controllers of the host: the ones BlueZ manages and the ones another program
     * holds exclusively (those only the kernel knows).
     */
    async listControllers(): Promise<BluetoothController[]> {
        const objects = await this.objects();
        let result: BluetoothController[];
        if (objects) {
            result = Bluetooth.controllersOf(objects);
        } else {
            // fallback: bluetoothctl list
            const out = await this.run(['list'], 10_000);
            result = [];
            for (const line of out.split('\n')) {
                const m = line.match(/Controller\s+([0-9A-F:]{17})\s+(.*?)(\s+\[default\])?\s*$/i);
                if (m) {
                    result.push({
                        mac: normalizeMac(m[1]),
                        name: m[2],
                        path: '',
                        powered: true,
                        isDefault: !!m[3],
                        inBluez: true,
                    });
                }
            }
        }
        for (const hw of await listKernelControllers()) {
            const known = result.find(c => (hw.mac && c.mac === hw.mac) || (!!c.hci && c.hci === hw.hci));
            if (known) {
                known.hci ||= hw.hci;
                known.bus = hw.bus;
                known.product = hw.product;
            } else {
                result.push({
                    mac: hw.mac,
                    name: hw.product || hw.hci,
                    path: '',
                    powered: false,
                    isDefault: false,
                    hci: hw.hci,
                    bus: hw.bus,
                    product: hw.product,
                    inBluez: false,
                });
            }
        }
        result.sort((a, b) => (a.hci || a.mac).localeCompare(b.hci || b.mac, undefined, { numeric: true }));
        return result;
    }

    /** The controller this instance uses (null if not found) */
    async currentController(): Promise<BluetoothController | null> {
        const objects = await this.objects();
        if (objects) {
            return this.selectController(objects);
        }
        const list = await this.listControllers();
        return (this.controller ? list.find(c => c.mac === this.controller) : list.find(c => c.isDefault)) || null;
    }

    // ---------------- status ----------------

    /** true if BlueZ runs and the controller is present (switches it on if needed) */
    async isAvailable(): Promise<boolean> {
        const objects = await this.objects();
        if (objects) {
            const controller = this.selectController(objects);
            if (!controller) {
                const free = Bluetooth.controllersOf(objects).filter(c => !this.usedBy(c));
                const owner = this.controller ? this.usedBy({ mac: this.controller }) : undefined;
                const freeText = free.map(c => c.mac).join(', ') || 'none';
                if (owner) {
                    this.log.error(
                        `Bluetooth controller ${this.controller} is used by ${owner} and cannot be used. Free: ${freeText}`,
                    );
                } else if (this.controller) {
                    this.log.error(
                        `Bluetooth controller ${this.controller} not found (in use by another program?). Free: ${freeText}`,
                    );
                } else if (!Bluetooth.controllersOf(objects).length) {
                    this.log.error(`No Bluetooth controller found. ${noControllerReason(en => en)}`);
                } else {
                    this.log.error('No free Bluetooth controller found');
                }
                return false;
            }
            this.log.info(`Using Bluetooth controller ${controller.mac} (${controller.name})`);
            if (!controller.powered) {
                this.log.info(`Bluetooth controller ${controller.mac} is off, switching it on`);
                const result = await this.busctl([
                    'set-property',
                    'org.bluez',
                    controller.path,
                    'org.bluez.Adapter1',
                    'Powered',
                    'b',
                    'true',
                ]);
                if (result.code !== 0) {
                    this.log.warn(`Cannot switch on ${controller.mac}: ${result.out.trim()}`);
                }
            }
            return true;
        }
        // fallback without busctl
        const out = await this.run(['show'], 10_000);
        if (out.startsWith('__ENOENT__')) {
            this.log.error(`"${this.binary}" not found - install BlueZ (apt install bluez)`);
            return false;
        }
        if (/No default controller available/i.test(out) || !/Controller [0-9A-F:]{17}/i.test(out)) {
            this.log.error(
                `No Bluetooth controller found (${out.trim().split('\n')[0] || 'no output'}). ${noControllerReason(en => en)}`,
            );
            return false;
        }
        if (/Powered: no/i.test(out)) {
            this.log.info('Bluetooth controller is off, switching it on');
            await this.run(['power', 'on'], 10_000);
        }
        return true;
    }

    /** All devices BlueZ knows on the controller (also BLE sensors etc.) */
    listDevices(): Promise<BluetoothDevice[]> {
        return this.listDevicesUnlocked();
    }

    private async listDevicesUnlocked(): Promise<BluetoothDevice[]> {
        const objects = await this.objects();
        if (objects) {
            const controller = this.selectController(objects);
            if (!controller) {
                return [];
            }
            const result: BluetoothDevice[] = [];
            for (const [path, interfaces] of Object.entries(objects)) {
                const props = interfaces['org.bluez.Device1'];
                if (!props || !path.startsWith(`${controller.path}/`)) {
                    continue;
                }
                const device = deviceFromProperties(props);
                if (device) {
                    result.push(device);
                }
            }
            return result;
        }
        return this.listDevicesBluetoothctl();
    }

    private async listDevicesBluetoothctl(): Promise<BluetoothDevice[]> {
        const out = await this.run(['devices'], 10_000);
        const macs: string[] = [];
        for (const line of out.split('\n')) {
            const m = line.match(/Device\s+([0-9A-F:]{17})\s*(.*)$/i);
            if (m) {
                const mac = normalizeMac(m[1]);
                if (!macs.includes(mac)) {
                    macs.push(mac);
                }
                if (m[2] && !/^[0-9A-F-]{17}$/i.test(m[2].trim())) {
                    this.knownNames.set(mac, m[2].trim());
                }
            }
        }
        const result: BluetoothDevice[] = [];
        for (let i = 0; i < macs.length; i += 4) {
            const infos = await Promise.all(macs.slice(i, i + 4).map(mac => this.infoBluetoothctl(mac)));
            for (const info of infos) {
                if (info) {
                    result.push(info);
                }
            }
        }
        return result;
    }

    async info(mac: string): Promise<BluetoothDevice | null> {
        const address = normalizeMac(mac);
        const objects = await this.objects();
        if (objects) {
            const controller = this.selectController(objects);
            const props = controller
                ? objects[Bluetooth.devicePath(controller, address)]?.['org.bluez.Device1']
                : undefined;
            return props ? deviceFromProperties(props) : null;
        }
        return this.infoBluetoothctl(address);
    }

    private async infoBluetoothctl(address: string): Promise<BluetoothDevice | null> {
        const out = await this.run(['info', address], 10_000);
        if (!out.includes('Device') || /not available/i.test(out)) {
            return null;
        }
        const field = (name: string): string | undefined => {
            const m = out.match(new RegExp(`^\\s*${name}:\\s*(.*)$`, 'mi'));
            return m ? m[1].trim() : undefined;
        };
        const icon = field('Icon');
        const uuids = out.match(/UUID:.*$/gim) || [];
        const rssi = field('RSSI');
        return {
            mac: address,
            name: field('Alias') || field('Name') || this.knownNames.get(address) || address,
            paired: field('Paired') === 'yes',
            trusted: field('Trusted') === 'yes',
            connected: field('Connected') === 'yes',
            audioSink:
                uuids.some(u => u.toLowerCase().includes(A2DP_SINK_UUID)) ||
                !!icon?.startsWith('audio-') ||
                /Audio Sink/i.test(out),
            classic: !!field('Class'),
            icon,
            rssi: rssi ? parseInt(rssi, 10) || undefined : undefined,
        };
    }

    // ---------------- discovery ----------------

    /**
     * Discovers devices for `seconds` and returns all devices BlueZ knows on the controller afterwards.
     * The discovery runs in a bluetoothctl session, as BlueZ ends a discovery when its D-Bus client leaves.
     */
    scan(seconds: number): Promise<BluetoothDevice[]> {
        return this.serialized(async () => {
            const duration = Math.max(3, Math.min(60, Math.round(seconds)));
            const controller = await this.currentController();
            this.log.debug(
                `Scanning for Bluetooth devices on ${controller?.mac || 'default controller'} for ${duration} s`,
            );
            const session = await this.openSession(controller?.mac || '', false);
            try {
                session.send('scan on');
                await sleep(duration * 1000);
                session.send('scan off');
                await session.waitFor(/Discovery stopped|Discovering: no/i, 2000);
            } finally {
                await session.close();
            }
            if (/Failed to start discovery|not available|No default controller/i.test(session.text)) {
                this.log.warn(`Bluetooth discovery: ${lastMeaningfulLine(session.text)}`);
            }
            return this.listDevicesUnlocked();
        });
    }

    /** Starts bluetoothctl on the controller; with `agent` it answers the pairing questions itself */
    private async openSession(controllerMac: string, agent: boolean): Promise<BluetoothctlSession> {
        const session = new BluetoothctlSession(this.binary, agent ? ['--agent', 'NoInputNoOutput'] : [], this.log);
        // bluetoothctl reads the controllers first
        await session.waitFor(/Agent registered|Controller [0-9A-F:]{17}|Waiting to connect/i, 3000, 0);
        await sleep(300);
        if (controllerMac) {
            session.send(`select ${controllerMac}`);
        }
        if (agent) {
            session.send('default-agent');
        }
        return session;
    }

    // ---------------- pairing / connection ----------------

    /** Calls a method of a device or controller object; returns '' or the error text */
    private async call(path: string, iface: string, method: string, args: string[], timeoutS: number): Promise<string> {
        const result = await this.busctl(
            [`--timeout=${timeoutS}`, 'call', 'org.bluez', path, iface, method, ...args],
            (timeoutS + 5) * 1000,
        );
        return result.code === 0 ? '' : result.out.trim() || `error ${result.code}`;
    }

    /** Pairs, trusts and connects a device. The device has to be in pairing mode. */
    pairAndConnect(mac: string): Promise<BluetoothDevice | null> {
        return this.serialized(async () => {
            const address = normalizeMac(mac);
            let info = await this.info(address);
            if (!info?.paired) {
                await this.pairUnlocked(address, !!info);
                info = await this.info(address);
                if (!info?.paired) {
                    throw new Error(this.pairingError(address, 'not paired'));
                }
            }
            if (!info.trusted) {
                await this.setTrusted(address);
            }
            await this.connectUnlocked(address);
            return this.info(address);
        });
    }

    /**
     * Pairs in one bluetoothctl session on the controller: discover until the speaker is seen (BlueZ
     * forgets unpaired devices about 30 s after a discovery), stop the discovery, pair, trust.
     */
    private async pairUnlocked(address: string, known: boolean): Promise<void> {
        const controller = await this.currentController();
        const session = await this.openSession(controller?.mac || '', true);
        try {
            const scanMark = session.mark;
            session.send('scan on');
            const seen = await session.waitFor(
                new RegExp(`\\[(?:NEW|CHG)\\] Device ${address}`, 'i'),
                PAIR_SCAN_MS,
                scanMark,
            );
            session.send('scan off');
            await session.waitFor(/Discovery stopped|Discovering: no/i, 3000);
            if (!seen && !known) {
                throw new Error(
                    this.t(
                        `Speaker ${address} was not found. Put it into pairing mode (usually: hold the Bluetooth button until the LED blinks) and try again.`,
                        `Lautsprecher ${address} wurde nicht gefunden. In den Kopplungsmodus versetzen (meist: Bluetooth-Taste halten, bis die LED blinkt) und erneut versuchen.`,
                    ),
                );
            }
            this.log.info(`Pairing with ${address} on ${controller?.mac || 'the default controller'}`);
            const pairMark = session.mark;
            session.send(`pair ${address}`);
            const result = await session.waitFor(
                new RegExp(
                    `Pairing successful|Failed to pair[^\\n]*|Device ${address} not available|\\[DEL\\] Device ${address}`,
                    'i',
                ),
                PAIR_TIMEOUT_MS,
                pairMark,
            );
            const text = result?.[0] || 'timeout';
            if (/Pairing successful|AlreadyExists/i.test(text)) {
                session.send(`trust ${address}`);
                await session.waitFor(/trust succeeded|Trusted: yes/i, 5000);
                return;
            }
            this.log.debug(`bluetoothctl: ${session.text.slice(pairMark).trim()}`);
            throw new Error(this.pairingError(address, text));
        } finally {
            await session.close();
        }
    }

    private pairingError(address: string, text: string): string {
        let hint: string;
        if (/AuthenticationFailed|AuthenticationRejected|AuthenticationCanceled/i.test(text)) {
            hint = this.t(
                'the speaker rejected the pairing. Is it in pairing mode and not connected to another device (phone, PC)?',
                'der Lautsprecher hat das Koppeln abgelehnt. Ist er im Kopplungsmodus und nicht mit einem anderen Gerät (Handy, PC) verbunden?',
            );
        } else if (/InProgress/i.test(text)) {
            hint = this.t(
                'another pairing is running, try again',
                'es läuft gerade ein anderer Kopplungsvorgang, bitte erneut versuchen',
            );
        } else {
            hint = this.t(
                'the speaker did not answer. Put it into pairing mode (usually: hold the Bluetooth button until the LED blinks) and bring it closer.',
                'der Lautsprecher hat nicht geantwortet. In den Kopplungsmodus versetzen (meist: Bluetooth-Taste halten, bis die LED blinkt) und näher heranbringen.',
            );
        }
        return this.t(
            `Pairing with ${address} failed: ${hint} (${text.trim()})`,
            `Koppeln mit ${address} fehlgeschlagen: ${hint} (${text.trim()})`,
        );
    }

    private async setTrusted(address: string): Promise<void> {
        const objects = await this.objects();
        const controller = objects ? this.selectController(objects) : null;
        if (controller) {
            await this.busctl([
                'set-property',
                'org.bluez',
                Bluetooth.devicePath(controller, address),
                'org.bluez.Device1',
                'Trusted',
                'b',
                'true',
            ]);
        } else {
            await this.run(['trust', address]);
        }
    }

    connect(mac: string): Promise<boolean> {
        return this.serialized(() => this.connectUnlocked(normalizeMac(mac)));
    }

    private async connectUnlocked(address: string): Promise<boolean> {
        const objects = await this.objects();
        const controller = objects ? this.selectController(objects) : null;
        let error: string;
        if (controller) {
            error = await this.call(Bluetooth.devicePath(controller, address), 'org.bluez.Device1', 'Connect', [], 30);
        } else {
            error = lastMeaningfulLine(await this.run(['--timeout', '20', 'connect', address], 30_000));
        }
        const info = await this.info(address);
        if (!info?.connected) {
            this.log.debug(`Bluetooth connect ${address}: ${error}`);
        }
        return !!info?.connected;
    }

    disconnect(mac: string): Promise<void> {
        return this.serialized(async () => {
            const address = normalizeMac(mac);
            const objects = await this.objects();
            const controller = objects ? this.selectController(objects) : null;
            if (controller) {
                await this.call(Bluetooth.devicePath(controller, address), 'org.bluez.Device1', 'Disconnect', [], 15);
            } else {
                await this.run(['disconnect', address], 15_000);
            }
        });
    }

    remove(mac: string): Promise<void> {
        return this.serialized(async () => {
            const address = normalizeMac(mac);
            const objects = await this.objects();
            const controller = objects ? this.selectController(objects) : null;
            if (controller) {
                await this.call(
                    controller.path,
                    'org.bluez.Adapter1',
                    'RemoveDevice',
                    ['o', Bluetooth.devicePath(controller, address)],
                    15,
                );
            } else {
                await this.run(['remove', address], 15_000);
            }
        });
    }
}

interface Waiter {
    regex: RegExp;
    from: number;
    resolve: (match: RegExpMatchArray | null) => void;
    timer: Timer;
}

/** An interactive bluetoothctl session: send commands, wait for output, answer the agent's questions */
export class BluetoothctlSession {
    private output = '';
    /** Start of an escape sequence split between two chunks */
    private pending = '';
    private answered = 0;
    private closed = false;
    private waiters: Waiter[] = [];
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly done: Promise<void>;

    constructor(
        binary: string,
        args: string[],
        private readonly log: Logger,
    ) {
        this.child = spawn(binary, args, { windowsHide: true });
        // writing after the end must not crash the adapter
        this.child.stdin.on('error', () => undefined);
        this.done = new Promise(resolve => {
            const finish = (): void => {
                this.closed = true;
                this.check();
                resolve();
            };
            this.child.on('close', finish);
            this.child.on('error', err => {
                this.output += `\n${err.message}\n`;
                finish();
            });
        });
        const onData = (data: Buffer): void => {
            let text = this.pending + data.toString();
            const esc = text.lastIndexOf('\x1b');
            // eslint-disable-next-line no-control-regex
            if (esc !== -1 && !/^\x1b\[[0-9;?]*[A-Za-z]/.test(text.slice(esc))) {
                this.pending = text.slice(esc);
                text = text.slice(0, esc);
            } else {
                this.pending = '';
            }
            this.output += text.replace(ANSI_REGEX, '').replace(/\r/g, '');
            this.answerAgent();
            this.check();
        };
        this.child.stdout.on('data', onData);
        this.child.stderr.on('data', onData);
    }

    get text(): string {
        return this.output;
    }

    /** Position in the output, to wait only for what comes after it */
    get mark(): number {
        return this.output.length;
    }

    send(line: string): void {
        if (!this.closed && this.child.stdin.writable) {
            this.child.stdin.write(`${line}\n`);
        }
    }

    /** Resolves with the first match in the output after `from`, or null after the timeout */
    waitFor(regex: RegExp, timeoutMs: number, from = this.mark): Promise<RegExpMatchArray | null> {
        return new Promise(resolve => {
            const waiter: Waiter = {
                regex,
                from,
                resolve,
                timer: startTimeout(() => {
                    this.waiters = this.waiters.filter(w => w !== waiter);
                    resolve(null);
                }, timeoutMs),
            };
            this.waiters.push(waiter);
            this.check();
        });
    }

    async close(): Promise<void> {
        if (!this.closed) {
            this.send('quit');
            const timer = startTimeout(() => this.child.kill('SIGKILL'), 3000);
            await this.done;
            stopTimeout(timer);
        }
    }

    private check(): void {
        for (const waiter of [...this.waiters]) {
            const match = this.output.slice(waiter.from).match(waiter.regex);
            if (match || this.closed) {
                stopTimeout(waiter.timer);
                this.waiters = this.waiters.filter(w => w !== waiter);
                waiter.resolve(match);
            }
        }
    }

    /** Questions of the agent: legacy PIN, passkey confirmation, service authorization */
    private answerAgent(): void {
        for (;;) {
            const rest = this.output.slice(this.answered);
            const m = rest.match(/\[agent\] (Enter PIN code|Enter passkey[^:\n]*|[^\n]*\(yes\/no\)):/i);
            if (!m) {
                return;
            }
            this.answered += (m.index || 0) + m[0].length;
            const answer = /yes\/no/i.test(m[1]) ? 'yes' : '0000';
            this.log.debug(`Bluetooth agent: "${m[1]}" -> ${answer}`);
            this.send(answer);
        }
    }
}

interface KernelController {
    hci: string;
    mac: string;
    bus: string;
    product: string;
}

async function readText(file: string): Promise<string> {
    try {
        return (await fs.readFile(file, 'utf8')).trim();
    } catch {
        return '';
    }
}

/** Controllers the kernel knows (/sys/class/bluetooth) with bus, USB product and - via hciconfig - address */
export async function listKernelControllers(): Promise<KernelController[]> {
    const result: KernelController[] = [];
    let entries: string[];
    try {
        entries = (await fs.readdir('/sys/class/bluetooth')).filter(e => /^hci\d+$/.test(e));
    } catch {
        return result;
    }
    for (const hci of entries) {
        const base = path.join('/sys/class/bluetooth', hci, 'device');
        let bus = '';
        let product = '';
        try {
            bus = path.basename(await fs.realpath(path.join(base, 'subsystem')));
        } catch {
            // no device link
        }
        if (bus === 'usb') {
            // "device" is the USB interface, its parent the USB device with the strings
            const usbDevice = path.dirname(await fs.realpath(base).catch(() => base));
            const manufacturer = await readText(path.join(usbDevice, 'manufacturer'));
            const name = await readText(path.join(usbDevice, 'product'));
            product = [manufacturer, name].filter(Boolean).join(' ');
        }
        result.push({ hci, mac: '', bus, product });
    }
    // hciconfig also shows the address of controllers in the HCI user channel (invisible to BlueZ)
    const out = await exec('hciconfig', [], 5000);
    if (!out.missing) {
        for (const block of out.out.split(/\n(?=hci\d+:)/)) {
            const m = block.match(/^(hci\d+):[\s\S]*?BD Address:\s*([0-9A-F:]{17})/i);
            if (m) {
                const entry = result.find(r => r.hci === m[1]);
                if (entry) {
                    entry.mac = normalizeMac(m[2]);
                }
            }
        }
    }
    return result;
}

function lastMeaningfulLine(output: string): string {
    const lines = output
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !/^\[.*\]#?$/.test(l) && !/Agent registered|Agent unregistered/i.test(l));
    return lines[lines.length - 1] || 'no output';
}
