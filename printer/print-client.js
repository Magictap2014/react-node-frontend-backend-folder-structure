// Copy this file into any program on the same computer as the printer driver.
// It prints a PDF, PNG or JPG on the printer chosen for a saved setup page (/conf), fitted into that page's
// logical print area. Needs Node 18+ and the driver running (run-driver.sh).
//
//   const { printWithSetup } = require('./print-client');
//   await printWithSetup({ setupId: 'abc123', file: '/path/to/label.pdf' });
//
// Command line:   node print-client.js <setupId> <file>
//
// The setup id is shown in the setup page's address (or its id in the setups list).
// PRINTER_LOCAL_URL overrides the driver address (default http://127.0.0.1:9124).

const fs = require('fs');
const path = require('path');

const DRIVER_URL = (process.env.PRINTER_LOCAL_URL || 'http://127.0.0.1:9124').replace(/\/+$/, '');
const MIME_BY_EXTENSION = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** @returns {Promise<{ ok: true, job: string, printer: string, setup: string, setupSource: string }>} */
async function printWithSetup({ setupId, file, name }) {
  const mime = MIME_BY_EXTENSION[path.extname(file).toLowerCase()];
  if (!mime) throw new Error('Only PDF, PNG and JPG files can be printed');
  const data = fs.readFileSync(file).toString('base64');
  const res = await fetch(`${DRIVER_URL}/print`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupId, document: { name: name || path.basename(file), mime, data } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Print failed (${res.status})`);
  return body;
}

module.exports = { printWithSetup };

if (require.main === module) {
  const [setupId, file] = process.argv.slice(2);
  if (!setupId || !file) {
    console.error('Usage: node print-client.js <setupId> <file>');
    process.exit(1);
  }
  printWithSetup({ setupId, file })
    .then((result) => console.log(`Sent to ${result.printer} with "${result.setup}" (job ${result.job})`))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
