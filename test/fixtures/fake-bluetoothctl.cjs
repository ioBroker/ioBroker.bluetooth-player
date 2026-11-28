// Simulates an interactive bluetoothctl session for the tests (colours, prompts, agent questions)
const readline = require('node:readline');
const MAC = 'F4:B6:88:8B:24:3C';
const out = text => process.stdout.write(text);
const prompt = () => out('\x1b[0;94m[bluetooth]\x1b[0m# ');
out('Agent registered\n');
prompt();
let waitingForConfirm = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
    const [cmd, arg] = line.trim().split(/\s+/);
    if (waitingForConfirm) {
        waitingForConfirm = false;
        if (cmd === 'yes') {
            out(`\n[\x1b[0;93mCHG\x1b[0m] Device ${MAC} Paired: yes\nPairing successful\n`);
        } else {
            out('\nFailed to pair: org.bluez.Error.AuthenticationRejected\n');
        }
        return prompt();
    }
    switch (cmd) {
        case 'select':
            out(`Controller ${arg} frigate #1 [default]\n`);
            break;
        case 'default-agent':
            out('Default agent request successful\n');
            break;
        case 'scan':
            if (arg === 'on') {
                out('Discovery started\n');
                // the escape sequence is split between two chunks
                setTimeout(() => out('[\x1b[0;9'), 200);
                setTimeout(() => out(`2mNEW\x1b[0m] Device ${MAC} Poly Sync 20-M\n`), 250);
            } else {
                out('Discovery stopped\n');
            }
            break;
        case 'pair':
            out(`Attempting to pair with ${arg}\n`);
            waitingForConfirm = true;
            setTimeout(() => out('[agent] Confirm passkey 123456 (yes/no): '), 100);
            return;
        case 'trust':
            out(`Changing ${arg} trust succeeded\n`);
            break;
        case 'quit':
            process.exit(0);
    }
    prompt();
});
