// Stands in for aplay/pacat in the tests: reads the PCM and writes how many bytes it got to the file argv[2]
const fs = require('node:fs');

let bytes = 0;
process.stdin.on('data', data => {
    bytes += data.length;
    fs.writeFileSync(process.argv[2], String(bytes));
});
process.stdin.on('end', () => process.exit(0));
