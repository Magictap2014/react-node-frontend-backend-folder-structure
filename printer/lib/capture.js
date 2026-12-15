// Scanner capture on the driver laptop. Runs only where the scanner is plugged in.
// Linux only for now: scanners go through SANE (`scanimage`, package sane-utils).
// Cameras are not handled here: the page uses the camera of the computer the browser runs on.

const { execFile } = require('child_process');

const httpError = (status, message) => Object.assign(new Error(message), { status });

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'buffer', timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(httpError(501, `${cmd} is not installed on this computer. Install it with: sudo apt install sane-utils`));
        const detail = stderr && stderr.length ? stderr.toString().trim() : err.message;
        return reject(httpError(502, detail || `${cmd} failed`));
      }
      resolve(stdout);
    });
  });
}

/** Scanners that SANE can see on this computer. Can be slow, because SANE probes every backend. */
async function listSources(kind) {
  if (kind !== 'scanner') throw httpError(400, 'Only scanners are listed here');
  if (process.platform !== 'linux') {
    return { sources: [], warnings: ['Scanner capture runs on Linux only for now.'] };
  }
  const sources = [];
  const warnings = [];
  try {
    const out = (await run('scanimage', ['-L'], 20000)).toString();
    for (const line of out.split('\n')) {
      const m = line.match(/^device `(.+?)' is a (.*)$/);
      if (m) sources.push({ kind: 'scanner', id: m[1], name: m[2].trim() });
    }
  } catch (err) {
    warnings.push(`Scanner: ${err.message}`);
  }
  return { sources, warnings };
}

/** One colour scan at 150 dpi, as PNG. Returns { mimeType, data } with base64 data. */
async function captureImage({ kind, id } = {}) {
  if (kind !== 'scanner') throw httpError(400, 'Only scanners can be captured here');
  if (typeof id !== 'string' || !id || id.length > 256 || id.startsWith('-')) throw httpError(400, 'Choose a scanner first');
  const png = await run('scanimage', ['-d', id, '--format=png', '--resolution', '150', '--mode', 'Color'], 180000);
  return { mimeType: 'image/png', data: png.toString('base64') };
}

module.exports = { listSources, captureImage };
