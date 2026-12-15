// Shared by both driver entry points: validate a test-print request, check the printer, and submit it.

const { discoverPrinters } = require('./discovery');
const { submitTestPrint } = require('./testPrint');

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * @param {{ printerId: string, config: object }} request  printerId is the id from this driver's own printer list.
 * @returns {Promise<{ job: string, printer: string }>}
 * @throws {Error} with .status set to the HTTP-style status the caller should report.
 */
async function runTestPrint({ printerId, config, layers, testContent }) {
  if (!config || typeof config !== 'object') throw httpError(400, 'Missing print config');
  if (!printerId) throw httpError(400, 'Select a printer first');

  const { printers, platform } = await discoverPrinters();
  if (platform !== 'cups') throw httpError(501, 'Test print is currently supported on Linux and macOS (CUPS) only');
  const printer = printers.find((p) => p.id === printerId);
  if (!printer) throw httpError(404, 'Printer not found. Refresh the list and try again.');
  if (!printer.installed) throw httpError(409, `${printer.name} is not installed as a print queue yet. Add it with CUPS (lpadmin) first.`);

  try {
    const job = await submitTestPrint({ queueName: printer.name, config, layers, testContent });
    return { job, printer: printer.name };
  } catch (err) {
    if (err instanceof TypeError) throw httpError(400, 'Invalid print config');
    throw err;
  }
}

module.exports = { runTestPrint, httpError };
