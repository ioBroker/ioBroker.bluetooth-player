/**
 * The check buttons of the instance settings: Bluetooth (bluetoothctl), audio output, AirPlay
 * (shairport-sync) and ffmpeg. A check first installs what is missing - with the rights of the
 * system setup - and then reports line by line: ✔ fine, ✘ problem, • information.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { AirPlayReceiver } from './airplay';
import { type OutputConfig, findPulseSink, outputEnv, splitCommandLine } from './audioOutput';
import { type Bluetooth, type BluetoothController, noControllerReason } from './bluetooth';
import { type SetupReport, type SystemSetup, requiredPackages } from './systemSetup';

export interface CheckSpeaker {
    name: string;
    mac: string;
    airplay: AirPlayReceiver | null;
}

export interface CheckContext {
    output: OutputConfig;
    bluetooth: Bluetooth;
    setup: SystemSetup;
    /** "Set up the system automatically" - allows installing */
    autoSetup: boolean;
    bluetoothctlPath: string;
    ffmpegPath: string;
    shairportPath: string;
    /** The running speakers */
    speakers: CheckSpeaker[];
    /** A speaker of the configuration has AirPlay enabled */
    airplayConfigured: boolean;
    /** The controller selected in the settings ('' = automatic) */
    configuredController: string;
    t(en: string, de: string): string;
    controllerLabel(controller: BluetoothController): string;
    /** Reads which controllers other instances use */
    refreshExcluded(): Promise<void>;
}

interface RunResult {
    code: number;
    stdout: Buffer;
    /** stdout and stderr as text */
    out: string;
    missing: boolean;
}

function run(binary: string, args: string[], timeoutMs = 15_000, env?: NodeJS.ProcessEnv): Promise<RunResult> {
    return new Promise(resolve => {
        const child = execFile(
            binary,
            args,
            { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer', env, windowsHide: true },
            (error, stdout, stderr) => {
                const err = error as (Error & { code?: number | string }) | null;
                resolve({
                    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                    stdout: stdout || Buffer.alloc(0),
                    out: `${stdout?.toString() || ''}${stderr?.toString() || ''}`,
                    missing: err?.code === 'ENOENT',
                });
            },
        );
        child.stdin?.end();
    });
}

function lastLine(text: string): string {
    return (
        text
            .trim()
            .split('\n')
            .map(l => l.trim())
            .filter(Boolean)
            .pop() || ''
    );
}

class Report {
    private readonly lines: string[] = [];

    constructor(private readonly t: CheckContext['t']) {}

    ok(text: string): void {
        this.lines.push(`✔ ${text}`);
    }

    bad(text: string): void {
        this.lines.push(`✘ ${text}`);
    }

    info(text: string): void {
        this.lines.push(`• ${text}`);
    }

    title(text: string): void {
        if (this.lines.length) {
            this.lines.push('');
        }
        this.lines.push(`— ${text} —`);
    }

    /** What the installation did (only changes and problems - the checks show the rest) */
    setup(report: SetupReport): void {
        report.done.forEach(line => this.ok(`${this.t('set up', 'eingerichtet')}: ${line}`));
        report.problems.forEach(line => this.bad(line));
        if (report.manual.length) {
            this.bad(
                this.t(
                    `no root rights (sudo) to install. Run once on this host: ${report.manual.join(' ; ')}`,
                    `keine Root-Rechte (sudo) zum Installieren. Einmal auf diesem Rechner ausführen: ${report.manual.join(' ; ')}`,
                ),
            );
        }
    }

    get text(): string {
        return this.lines.join('\n');
    }
}

/** Bluetooth radios that rfkill blocks (soft: can be unblocked, hard: switch / firmware) */
async function rfkillBlocked(): Promise<string[]> {
    const result: string[] = [];
    let entries: string[];
    try {
        entries = await fs.readdir('/sys/class/rfkill');
    } catch {
        return result;
    }
    for (const entry of entries) {
        const dir = path.join('/sys/class/rfkill', entry);
        const read = (name: string): Promise<string> =>
            fs.readFile(path.join(dir, name), 'utf8').then(
                v => v.trim(),
                () => '',
            );
        if ((await read('type')) !== 'bluetooth') {
            continue;
        }
        const [soft, hard, name] = await Promise.all([read('soft'), read('hard'), read('name')]);
        if (hard === '1') {
            result.push(`${name || entry} (hard)`);
        } else if (soft === '1') {
            result.push(`${name || entry} (soft)`);
        }
    }
    return result;
}

async function serviceLine(
    r: Report,
    ctx: CheckContext,
    service: string,
    label: string,
    needed: boolean,
): Promise<void> {
    const state = await ctx.setup.serviceState(service);
    if (!state) {
        return;
    }
    if (state === 'active') {
        r.ok(ctx.t(`${label} runs`, `${label} läuft`));
    } else if (needed) {
        r.bad(ctx.t(`${label} does not run (${state})`, `${label} läuft nicht (${state})`));
    } else {
        r.info(ctx.t(`${label} does not run (${state})`, `${label} läuft nicht (${state})`));
    }
}

// ---------------- Bluetooth ----------------

export async function checkBluetooth(ctx: CheckContext, r = new Report(ctx.t)): Promise<string> {
    const { t } = ctx;
    r.title('Bluetooth');
    if (!ctx.bluetoothctlPath) {
        r.setup(await ctx.setup.ensure(['bluez'], ctx.autoSetup));
    }
    const binary = ctx.bluetoothctlPath || 'bluetoothctl';
    const version = await run(binary, ['--version'], 5000);
    if (version.missing) {
        r.bad(t(`${binary} not found (package bluez)`, `${binary} nicht gefunden (Paket bluez)`));
    } else {
        r.ok(`bluetoothctl ${lastLine(version.out).replace(/^bluetoothctl:?\s*/i, '')}`);
    }
    await serviceLine(r, ctx, 'bluetooth', t('Bluetooth service', 'Bluetooth-Dienst'), true);
    const blocked = await rfkillBlocked();
    if (blocked.length) {
        r.bad(t(`blocked by rfkill: ${blocked.join(', ')}`, `durch rfkill gesperrt: ${blocked.join(', ')}`));
    }

    await ctx.refreshExcluded();
    const controllers = await ctx.bluetooth.listControllers();
    if (controllers.some(c => c.inBluez && c.path)) {
        r.ok(t('D-Bus access to BlueZ', 'D-Bus-Zugriff auf BlueZ'));
    } else if (controllers.length) {
        r.bad(
            t(
                'no D-Bus access to BlueZ (busctl) - only the default controller can be used',
                'kein D-Bus-Zugriff auf BlueZ (busctl) – nur der Standard-Controller nutzbar',
            ),
        );
    }
    const current = await ctx.bluetooth.currentController();
    for (const c of controllers) {
        const label = ctx.controllerLabel(c);
        if (current && c.mac === current.mac) {
            if (c.powered) {
                r.ok(t(`for the speakers: ${label}`, `für die Lautsprecher: ${label}`));
            } else {
                r.bad(t(`for the speakers: ${label} - switched off`, `für die Lautsprecher: ${label} – ausgeschaltet`));
            }
        } else {
            r.info(label);
        }
    }
    if (!controllers.length) {
        r.bad(t('no Bluetooth controller found', 'kein Bluetooth-Controller gefunden'));
        r.info(noControllerReason(t));
    } else if (!current) {
        r.bad(
            ctx.configuredController
                ? t(
                      `the selected controller ${ctx.configuredController} cannot be used`,
                      `der gewählte Controller ${ctx.configuredController} ist nicht nutzbar`,
                  )
                : t('no free Bluetooth controller', 'kein freier Bluetooth-Controller'),
        );
    }

    const devices = current ? await ctx.bluetooth.listDevices() : [];
    for (const speaker of ctx.speakers) {
        const d = devices.find(x => x.mac === speaker.mac);
        const name = `${speaker.name} (${speaker.mac})`;
        if (!d) {
            r.bad(
                t(
                    `${name}: not known to this controller - pair it again`,
                    `${name}: diesem Controller unbekannt – neu koppeln`,
                ),
            );
            continue;
        }
        const flags = [
            d.paired ? t('paired', 'gekoppelt') : t('not paired', 'nicht gekoppelt'),
            d.trusted ? t('trusted', 'vertraut') : t('not trusted', 'nicht vertraut'),
            d.connected ? t('connected', 'verbunden') : t('not connected', 'nicht verbunden'),
        ].join(', ');
        if (!d.paired) {
            r.bad(`${name}: ${flags}`);
        } else if (d.connected) {
            r.ok(`${name}: ${flags}`);
        } else {
            r.info(`${name}: ${flags}`);
        }
    }
    if (!ctx.speakers.length) {
        r.info(t('no speaker set up yet', 'noch kein Lautsprecher eingerichtet'));
    }
    const others = devices.filter(d => d.paired && !ctx.speakers.some(s => s.mac === d.mac));
    if (others.length) {
        r.info(
            t(
                `also paired: ${others.map(d => `${d.name} (${d.mac})`).join(', ')}`,
                `außerdem gekoppelt: ${others.map(d => `${d.name} (${d.mac})`).join(', ')}`,
            ),
        );
    }
    return r.text;
}

// ---------------- audio output ----------------

/** Lines of `bluealsa-aplay -L` that describe the A2DP output of a device */
export function hasBluealsaA2dp(listing: string, mac: string): boolean {
    return listing
        .split('\n')
        .some(
            line =>
                line.trim().startsWith('bluealsa:') &&
                line.toUpperCase().includes(`DEV=${mac.toUpperCase()}`) &&
                /PROFILE=a2dp/i.test(line),
        );
}

export async function checkAudio(ctx: CheckContext, r = new Report(ctx.t)): Promise<string> {
    const { t, output } = ctx;
    const names: Record<string, string> = {
        bluealsa: 'bluez-alsa (aplay)',
        pulse: 'PulseAudio / PipeWire (pacat)',
        custom: t('custom command', 'eigener Befehl'),
    };
    r.title(t(`Audio output: ${names[output.backend]}`, `Audioausgabe: ${names[output.backend]}`));
    if (output.backend !== 'custom') {
        const packages = requiredPackages(output.backend, false).filter(p => p !== 'bluez' && p !== 'ffmpeg');
        r.setup(await ctx.setup.ensure(packages, ctx.autoSetup));
    }

    if (output.backend === 'bluealsa') {
        await serviceLine(r, ctx, 'bluealsa', t('bluez-alsa service', 'bluez-alsa-Dienst'), true);
        const aplay = await run(output.aplayPath || 'aplay', ['--version'], 5000);
        if (aplay.missing) {
            r.bad(t('aplay not found (package alsa-utils)', 'aplay nicht gefunden (Paket alsa-utils)'));
        } else {
            r.ok(lastLine(aplay.out.split('\n')[0]));
        }
        const listing = await run('bluealsa-aplay', ['-L'], 10_000);
        if (listing.missing) {
            r.info(
                t(
                    'bluealsa-aplay not found - cannot list the Bluetooth outputs',
                    'bluealsa-aplay nicht gefunden – Bluetooth-Ausgänge nicht auflistbar',
                ),
            );
        } else if (listing.code !== 0 && !listing.out.includes('bluealsa:')) {
            r.bad(
                t(
                    `cannot read the bluez-alsa outputs: ${lastLine(listing.out) || `exit code ${listing.code}`}`,
                    `bluez-alsa-Ausgänge nicht lesbar: ${lastLine(listing.out) || `Exit-Code ${listing.code}`}`,
                ),
            );
        } else {
            for (const speaker of ctx.speakers) {
                if (hasBluealsaA2dp(listing.out, speaker.mac)) {
                    r.ok(
                        t(
                            `${speaker.name}: Bluetooth output (A2DP) ready`,
                            `${speaker.name}: Bluetooth-Ausgang (A2DP) bereit`,
                        ),
                    );
                } else {
                    r.bad(
                        t(
                            `${speaker.name}: no Bluetooth output (A2DP) - speaker not connected?`,
                            `${speaker.name}: kein Bluetooth-Ausgang (A2DP) – Lautsprecher nicht verbunden?`,
                        ),
                    );
                }
            }
        }
    } else if (output.backend === 'pulse') {
        const env = outputEnv(output);
        const info = await run(output.pactlPath || 'pactl', ['info'], 10_000, env);
        const server = info.out.match(/Server Name:\s*(.*)/)?.[1];
        if (info.missing) {
            r.bad(t('pactl not found (package pulseaudio-utils)', 'pactl nicht gefunden (Paket pulseaudio-utils)'));
        } else if (server) {
            r.ok(t(`sound server: ${server}`, `Soundserver: ${server}`));
            for (const speaker of ctx.speakers) {
                const sink = await findPulseSink(output, speaker.mac);
                if (sink) {
                    r.ok(`${speaker.name}: ${sink}`);
                } else {
                    r.bad(
                        t(
                            `${speaker.name}: no output (sink) - speaker not connected?`,
                            `${speaker.name}: kein Ausgang (Sink) – Lautsprecher nicht verbunden?`,
                        ),
                    );
                }
            }
        } else {
            r.bad(
                t(
                    `no PulseAudio/PipeWire server for the ioBroker user: ${lastLine(info.out)}. Set "Pulse server" (e.g. unix:/run/user/1000/pulse/native)`,
                    `kein PulseAudio/PipeWire-Server für den ioBroker-Benutzer: ${lastLine(info.out)}. „Pulse-Server“ eintragen (z. B. unix:/run/user/1000/pulse/native)`,
                ),
            );
        }
        if ((await run(output.pacatPath || 'pacat', ['--version'], 5000, env)).missing) {
            r.bad(t('pacat not found (package pulseaudio-utils)', 'pacat nicht gefunden (Paket pulseaudio-utils)'));
        }
    } else {
        const binary = splitCommandLine(output.customCommand || '')[0];
        if (!binary) {
            r.bad(t('no command entered', 'kein Befehl eingetragen'));
        } else {
            // "$1" keeps the name out of the shell syntax
            const found = await run('sh', ['-c', 'command -v -- "$1"', 'sh', binary], 5000);
            if (found.code === 0) {
                r.ok(t(`command found: ${lastLine(found.out)}`, `Befehl gefunden: ${lastLine(found.out)}`));
            } else {
                r.bad(t(`command not found: ${binary}`, `Befehl nicht gefunden: ${binary}`));
            }
        }
    }
    r.info(t(`output buffer: ${output.latencyMs} ms`, `Ausgabepuffer: ${output.latencyMs} ms`));
    if (ctx.speakers.length) {
        r.info(
            t('To hear it: "Play test" on the tab "Speakers"', 'Zum Anhören: „Test abspielen“ im Tab „Lautsprecher“'),
        );
    }
    return r.text;
}

// ---------------- AirPlay ----------------

export async function checkAirPlay(ctx: CheckContext, r = new Report(ctx.t)): Promise<string> {
    const { t } = ctx;
    r.title('AirPlay (shairport-sync)');
    if (!ctx.shairportPath) {
        r.setup(await ctx.setup.ensure(['shairport-sync', 'avahi-daemon'], ctx.autoSetup));
    }
    const binary = ctx.shairportPath || 'shairport-sync';
    const sps = await run(binary, ['-V'], 10_000);
    if (sps.missing) {
        r.bad(t(`${binary} not found (package shairport-sync)`, `${binary} nicht gefunden (Paket shairport-sync)`));
    } else {
        const version = lastLine(sps.out);
        r.ok(`shairport-sync ${version}`);
        if (/stdout/i.test(version)) {
            r.ok(t('can pass the audio to the adapter (stdout)', 'kann das Audio an den Adapter geben (stdout)'));
        } else {
            r.bad(
                t(
                    'built without the "stdout" output - the adapter gets no audio',
                    'ohne „stdout“-Ausgabe gebaut – der Adapter bekommt kein Audio',
                ),
            );
        }
        if (/AirPlay2/i.test(version)) {
            r.ok('AirPlay 2');
            await serviceLine(r, ctx, 'nqptp', t('nqptp (needed for AirPlay 2)', 'nqptp (nötig für AirPlay 2)'), true);
        } else {
            r.info(
                t(
                    'AirPlay 1 only - AirPlay 2 needs a build with AirPlay 2 support and nqptp',
                    'nur AirPlay 1 – AirPlay 2 braucht einen Build mit AirPlay-2-Unterstützung und nqptp',
                ),
            );
        }
        if (/avahi/i.test(version)) {
            await serviceLine(
                r,
                ctx,
                'avahi-daemon',
                t('Avahi (makes the receivers visible in the network)', 'Avahi (macht die Empfänger im Netz sichtbar)'),
                true,
            );
        }
        if ((await ctx.setup.serviceState('shairport-sync')) === 'active') {
            r.bad(
                t(
                    'the system service shairport-sync runs as well - it appears as an extra receiver',
                    'der Systemdienst shairport-sync läuft zusätzlich – er erscheint als weiterer Empfänger',
                ),
            );
        }
    }
    const receivers = ctx.speakers.filter(s => s.airplay);
    if (!receivers.length) {
        r.info(
            ctx.airplayConfigured
                ? t(
                      'AirPlay is enabled, but no receiver runs - save the settings to restart the instance',
                      'AirPlay ist eingeschaltet, aber kein Empfänger läuft – Einstellungen speichern, damit die Instanz neu startet',
                  )
                : t('no speaker has "AirPlay" enabled', 'bei keinem Lautsprecher ist „AirPlay“ eingeschaltet'),
        );
    }
    for (const speaker of receivers) {
        const receiver = speaker.airplay!;
        const udp = receiver.udpPorts;
        if (receiver.isRunning) {
            r.ok(
                t(
                    `${speaker.name}: receiver runs (TCP ${receiver.port}, UDP ${udp[0]}-${udp[udp.length - 1]})${receiver.isActive ? ', plays' : ''}`,
                    `${speaker.name}: Empfänger läuft (TCP ${receiver.port}, UDP ${udp[0]}-${udp[udp.length - 1]})${receiver.isActive ? ', spielt' : ''}`,
                ),
            );
        } else {
            const reason = receiver.lastMessage;
            r.bad(
                t(
                    `${speaker.name}: receiver does not run${reason ? ` (${reason})` : ''}`,
                    `${speaker.name}: Empfänger läuft nicht${reason ? ` (${reason})` : ''}`,
                ),
            );
        }
    }
    return r.text;
}

// ---------------- ffmpeg ----------------

export async function checkFfmpeg(ctx: CheckContext, r = new Report(ctx.t)): Promise<string> {
    const { t } = ctx;
    r.title('ffmpeg');
    if (!ctx.ffmpegPath) {
        r.setup(await ctx.setup.ensure(['ffmpeg'], ctx.autoSetup));
    }
    const binary = ctx.ffmpegPath || 'ffmpeg';
    const version = await run(binary, ['-hide_banner', '-version'], 10_000);
    if (version.missing) {
        r.bad(
            t(
                `${binary} not found (package ffmpeg) - needed to play URLs`,
                `${binary} nicht gefunden (Paket ffmpeg) – nötig zum Abspielen von URLs`,
            ),
        );
        return r.text;
    }
    r.ok(
        version.out
            .split('\n')[0]
            .replace(/\s*Copyright.*$/i, '')
            .trim(),
    );

    // decode a generated tone exactly like a stream: 48 kHz, stereo, s16le
    const decode = await run(
        binary,
        [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:duration=1',
            '-f',
            's16le',
            '-ar',
            '48000',
            '-ac',
            '2',
            'pipe:1',
        ],
        20_000,
    );
    if (decode.stdout.length >= 48_000 * 4 * 0.95) {
        r.ok(t('converts audio for the speakers (test tone)', 'wandelt Audio für die Lautsprecher (Testton)'));
    } else {
        r.bad(
            t(
                `cannot convert audio: ${lastLine(decode.out) || `exit code ${decode.code}`}`,
                `kann kein Audio wandeln: ${lastLine(decode.out) || `Exit-Code ${decode.code}`}`,
            ),
        );
    }

    const protocols = (await run(binary, ['-hide_banner', '-protocols'], 10_000)).out;
    const protocol = (name: string): boolean => new RegExp(`^\\s*${name}\\s*$`, 'm').test(protocols);
    if (protocol('https')) {
        r.ok(t('HTTPS streams', 'HTTPS-Streams'));
    } else {
        r.bad(
            t(
                'no HTTPS support - most radio streams will not play',
                'keine HTTPS-Unterstützung – die meisten Radiostreams spielen nicht',
            ),
        );
    }
    if (protocol('hls')) {
        r.ok('HLS (m3u8)');
    }

    const decoders = (await run(binary, ['-hide_banner', '-decoders'], 10_000)).out;
    const wanted: [string, RegExp][] = [
        ['MP3', /^\s*A\S*\s+mp3(float)?\s/m],
        ['AAC', /^\s*A\S*\s+aac\s/m],
        ['Opus', /^\s*A\S*\s+(lib)?opus\s/m],
        ['FLAC', /^\s*A\S*\s+flac\s/m],
        ['Vorbis', /^\s*A\S*\s+(lib)?vorbis\s/m],
    ];
    const found = wanted.filter(([, regex]) => regex.test(decoders)).map(([name]) => name);
    const missing = wanted.filter(([name]) => !found.includes(name)).map(([name]) => name);
    if (found.length) {
        r.ok(t(`formats: ${found.join(', ')}`, `Formate: ${found.join(', ')}`));
    }
    if (missing.length) {
        r.bad(t(`missing formats: ${missing.join(', ')}`, `fehlende Formate: ${missing.join(', ')}`));
    }
    return r.text;
}

/** Everything (the "Check system" button) */
export async function checkAll(ctx: CheckContext): Promise<string> {
    const r = new Report(ctx.t);
    await checkBluetooth(ctx, r);
    await checkAudio(ctx, r);
    await checkFfmpeg(ctx, r);
    if (ctx.airplayConfigured) {
        await checkAirPlay(ctx, r);
    }
    return r.text;
}
