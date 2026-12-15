// IPP printer for PrintingPress. Any device on the same network can add it as a printer: Windows, macOS, Linux,
// Android (built-in print service) and iOS speak IPP (Internet Printing Protocol) natively, so no driver is installed.
//
// Implements the parts of IPP/2.0 (RFC 8010, RFC 8011) a printer needs: Get-Printer-Attributes, Print-Job,
// Create-Job, Send-Document, Validate-Job, Get-Jobs, Get-Job-Attributes, Cancel-Job.
//
// Jobs are printed through the injected `printJob` function (the driver sends them to the printers ticked for this
// computer). Only devices on the local network (private addresses) or this computer may connect.

const crypto = require('crypto');
const http = require('http');

const TAG = {
  collection: 0x34,
  memberAttrName: 0x4a,
  endCollection: 0x37,
  operationGroup: 0x01,
  jobGroup: 0x02,
  end: 0x03,
  printerGroup: 0x04,
  integer: 0x21,
  boolean: 0x22,
  enum: 0x23,
  dateTime: 0x31,
  textWithoutLanguage: 0x41,
  nameWithoutLanguage: 0x42,
  keyword: 0x44,
  uri: 0x45,
  charset: 0x47,
  naturalLanguage: 0x48,
  mimeMediaType: 0x49,
};

const OP = {
  printJob: 0x0002,
  validateJob: 0x0004,
  createJob: 0x0005,
  sendDocument: 0x0006,
  cancelJob: 0x0008,
  getJobAttributes: 0x0009,
  getJobs: 0x000a,
  getPrinterAttributes: 0x000b,
};
const SUPPORTED_OPERATIONS = Object.values(OP);

const STATUS = { ok: 0x0000, badRequest: 0x0400, notFound: 0x0406, serverError: 0x0500, notSupported: 0x0501 };
const JOB_STATE = { pending: 3, processing: 5, canceled: 7, aborted: 8, completed: 9 };
const DOCUMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
const MAX_BODY_BYTES = 60 * 1024 * 1024;

const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- Encoding and decoding (RFC 8010) ----------

function decodeValue(tag, raw) {
  if (tag === TAG.integer || tag === TAG.enum) return raw.readInt32BE(0);
  if (tag === TAG.boolean) return raw[0] !== 0;
  if (tag === TAG.dateTime || raw.length === 0) return raw;
  return raw.toString('utf8');
}

/** Parses an IPP request. Attributes are kept by name; repeated values (no name after the first) are appended. */
function parseRequest(buf) {
  if (buf.length < 9) throw httpError(400, 'Request too short for IPP');
  const version = buf.readUInt16BE(0);
  const operation = buf.readUInt16BE(2);
  const requestId = buf.readUInt32BE(4);
  const attributes = new Map();
  let pos = 8;
  let lastName = '';
  while (pos < buf.length) {
    const tag = buf[pos];
    pos += 1;
    if (tag === TAG.end) break;
    if (tag <= 0x0f) continue; // group delimiter (operation, job, printer)
    const nameLength = buf.readUInt16BE(pos);
    pos += 2;
    const name = buf.toString('utf8', pos, pos + nameLength);
    pos += nameLength;
    const valueLength = buf.readUInt16BE(pos);
    pos += 2;
    const value = decodeValue(tag, buf.subarray(pos, pos + valueLength));
    pos += valueLength;
    const key = name || lastName;
    lastName = key;
    if (!attributes.has(key)) attributes.set(key, []);
    attributes.get(key).push(value);
  }
  const documentData = buf.subarray(pos);
  return { version, operation, requestId, attributes, documentData };
}

const first = (attributes, name) => (attributes.get(name) || [])[0];

function encodeValue(tag, value) {
  if (tag === TAG.integer || tag === TAG.enum) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(value, 0);
    return b;
  }
  if (tag === TAG.boolean) return Buffer.from([value ? 1 : 0]);
  return Buffer.from(String(value), 'utf8');
}

/** Builds an IPP response. groups: [{ tag, attrs: [[valueTag, name, value | value[]]] }] */
function encodeResponse(status, requestId, groups) {
  const u16 = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n, 0);
    return b;
  };
  const parts = [Buffer.from([0x02, 0x00]), u16(status), Buffer.alloc(4)]; // IPP/2.0
  parts[2].writeUInt32BE(requestId, 0);
  const attr = (valueTag, name, v) => {
    const nameBuf = Buffer.from(name, 'utf8');
    if (valueTag === TAG.collection) {
      // begCollection, then each member as memberAttrName + value, then endCollection (RFC 8010 section 3.1.6)
      parts.push(Buffer.from([TAG.collection]), u16(nameBuf.length), nameBuf, u16(0));
      for (const [memberName, memberTag, memberValue] of v) {
        const member = Buffer.from(memberName, 'utf8');
        parts.push(Buffer.from([TAG.memberAttrName]), u16(0), u16(member.length), member);
        attr(memberTag, '', memberValue);
      }
      parts.push(Buffer.from([TAG.endCollection]), u16(0), u16(0));
      return;
    }
    const valueBuf = encodeValue(valueTag, v);
    parts.push(Buffer.from([valueTag]), u16(nameBuf.length), nameBuf, u16(valueBuf.length), valueBuf);
  };
  for (const group of groups) {
    parts.push(Buffer.from([group.tag]));
    for (const [valueTag, name, value] of group.attrs) {
      const values = Array.isArray(value) && valueTag !== TAG.collection ? value : [value];
      values.forEach((v, i) => attr(valueTag, i === 0 ? name : '', v));
    }
  }
  parts.push(Buffer.from([TAG.end]));
  return Buffer.concat(parts);
}

// ---------- Printer description ----------

function printerAttributes({ uri, printerId, queuedJobs }) {
  return [
    [TAG.uri, 'printer-uri-supported', [uri]],
    [TAG.keyword, 'uri-security-supported', ['none']],
    [TAG.keyword, 'uri-authentication-supported', ['none']],
    [TAG.nameWithoutLanguage, 'printer-name', 'PrintingPress'],
    [TAG.textWithoutLanguage, 'printer-info', 'Prints on every printer ticked for this computer on the PrintingPress setup page'],
    [TAG.textWithoutLanguage, 'printer-make-and-model', 'PrintingPress (driverless)'],
    [TAG.enum, 'printer-state', 3],
    [TAG.keyword, 'printer-state-reasons', 'none'],
    [TAG.boolean, 'printer-is-accepting-jobs', true],
    [TAG.integer, 'queued-job-count', queuedJobs],
    [TAG.keyword, 'ipp-versions-supported', ['1.1', '2.0']],
    [TAG.enum, 'operations-supported', SUPPORTED_OPERATIONS],
    [TAG.charset, 'charset-configured', 'utf-8'],
    [TAG.charset, 'charset-supported', ['utf-8']],
    [TAG.naturalLanguage, 'natural-language-configured', 'en'],
    [TAG.naturalLanguage, 'generated-natural-language-supported', ['en']],
    [TAG.mimeMediaType, 'document-format-default', 'application/pdf'],
    [TAG.mimeMediaType, 'document-format-supported', DOCUMENT_TYPES],
    [TAG.boolean, 'color-supported', true],
    [TAG.uri, 'printer-uuid', [`urn:uuid:${printerId}`]],
    [TAG.keyword, 'compression-supported', ['none']],
    [TAG.keyword, 'pdl-override-supported', 'attempted'],
    [TAG.boolean, 'multiple-document-jobs-supported', false],
    [TAG.keyword, 'sides-supported', ['one-sided']],
    [TAG.keyword, 'sides-default', 'one-sided'],
    [TAG.keyword, 'media-default', 'iso_a4_210x297mm'],
    [TAG.keyword, 'media-supported', ['iso_a4_210x297mm', 'na_letter_8.5x11in', 'iso_a6_105x148mm', 'na_index-4x6_4x6in']],
    [TAG.collection, 'media-col-default', [['media-size', TAG.collection, [['x-dimension', TAG.integer, 21000], ['y-dimension', TAG.integer, 29700]]]]],
    [TAG.textWithoutLanguage, 'printer-location', ''],
    [TAG.uri, 'printer-more-info', [uri.replace(/^ipp:/, 'http:').replace(/\/ipp\/print$/, '/')]],
    [TAG.integer, 'printer-up-time', Math.floor(process.uptime())],
  ];
}

// ---------- Network access: this computer and the local network only ----------

function isLocalNetwork(address) {
  const a = String(address || '').replace(/^::ffff:/, '');
  if (a === '::1' || a === '127.0.0.1' || a.startsWith('127.')) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^169\.254\./.test(a)) return true;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(a) || /^fe80:/i.test(a); // IPv6 unique-local and link-local
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, 'Document is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- The printer ----------

/**
 * @param {{ printerId: string, port: number, printJob: (job: { name: string, mime: string, data: Buffer }) => Promise<{ printers: object[] }> }} options
 */
function createIppServer({ printerId, port, printJob }) {
  const jobs = new Map(); // job id -> { id, name, mime, state, created }
  let nextJobId = 1;

  const uriFor = (req) => `ipp://${req.headers.host || `localhost:${port}`}/ipp/print`;
  const activeJobs = () => [...jobs.values()].filter((j) => j.state === JOB_STATE.pending || j.state === JOB_STATE.processing).length;

  function jobGroup(job, uri) {
    return {
      tag: TAG.jobGroup,
      attrs: [
        [TAG.integer, 'job-id', job.id],
        [TAG.uri, 'job-uri', `${uri}/jobs/${job.id}`],
        [TAG.enum, 'job-state', job.state],
        [TAG.keyword, 'job-state-reasons', job.state === JOB_STATE.completed ? 'job-completed-successfully' : 'none'],
        [TAG.nameWithoutLanguage, 'job-name', job.name],
      ],
    };
  }

  function respondError(requestId, status, message) {
    return encodeResponse(status, requestId, [
      { tag: TAG.operationGroup, attrs: [[TAG.charset, 'attributes-charset', 'utf-8'], [TAG.naturalLanguage, 'attributes-natural-language', 'en'], [TAG.textWithoutLanguage, 'status-message', message]] },
    ]);
  }

  function okOperationGroup() {
    return { tag: TAG.operationGroup, attrs: [[TAG.charset, 'attributes-charset', 'utf-8'], [TAG.naturalLanguage, 'attributes-natural-language', 'en']] };
  }

  /** Prints a job now (synchronously) and returns the IPP response. */
  async function runPrint(job, data, requestId, uri) {
    job.state = JOB_STATE.processing;
    try {
      await printJob({ name: job.name, mime: job.mime, data });
      job.state = JOB_STATE.completed;
    } catch (err) {
      job.state = JOB_STATE.aborted;
      throw err;
    }
    return encodeResponse(STATUS.ok, requestId, [okOperationGroup(), jobGroup(job, uri)]);
  }

  function checkDocumentFormat(attributes) {
    const mime = first(attributes, 'document-format') || 'application/pdf';
    if (!DOCUMENT_TYPES.includes(mime)) throw httpError(415, `Document format ${mime} is not supported. Use PDF, JPEG or PNG.`);
    return mime;
  }

  async function handle(request, uri) {
    const { operation, requestId, attributes, documentData } = request;

    if (operation === OP.getPrinterAttributes) {
      return encodeResponse(STATUS.ok, requestId, [
        okOperationGroup(),
        { tag: TAG.printerGroup, attrs: printerAttributes({ uri, printerId, queuedJobs: activeJobs() }) },
      ]);
    }

    if (operation === OP.validateJob) {
      checkDocumentFormat(attributes);
      return encodeResponse(STATUS.ok, requestId, [okOperationGroup()]);
    }

    if (operation === OP.createJob) {
      const mime = checkDocumentFormat(attributes);
      const job = { id: nextJobId, name: first(attributes, 'job-name') || 'Document', mime, state: JOB_STATE.pending, created: Date.now() };
      nextJobId += 1;
      jobs.set(job.id, job);
      return encodeResponse(STATUS.ok, requestId, [okOperationGroup(), jobGroup(job, uri)]);
    }

    if (operation === OP.sendDocument) {
      const id = first(attributes, 'job-id');
      const job = jobs.get(id);
      if (!job) throw httpError(404, `Job ${id} does not exist`);
      if (job.state !== JOB_STATE.pending) throw httpError(409, `Job ${id} was already sent`);
      return runPrint(job, documentData, requestId, uri);
    }

    if (operation === OP.printJob) {
      const mime = checkDocumentFormat(attributes);
      const job = { id: nextJobId, name: first(attributes, 'job-name') || 'Document', mime, state: JOB_STATE.pending, created: Date.now() };
      nextJobId += 1;
      jobs.set(job.id, job);
      return runPrint(job, documentData, requestId, uri);
    }

    if (operation === OP.cancelJob) {
      const job = jobs.get(first(attributes, 'job-id'));
      if (!job) throw httpError(404, 'Job does not exist');
      if (job.state === JOB_STATE.pending) job.state = JOB_STATE.canceled;
      return encodeResponse(STATUS.ok, requestId, [okOperationGroup()]);
    }

    if (operation === OP.getJobAttributes) {
      const job = jobs.get(first(attributes, 'job-id'));
      if (!job) throw httpError(404, 'Job does not exist');
      return encodeResponse(STATUS.ok, requestId, [okOperationGroup(), jobGroup(job, uri)]);
    }

    if (operation === OP.getJobs) {
      const list = [...jobs.values()];
      return encodeResponse(STATUS.ok, requestId, [okOperationGroup(), ...list.map((j) => jobGroup(j, uri))]);
    }

    throw Object.assign(httpError(501, 'Operation not supported by PrintingPress'), { ippStatus: STATUS.notSupported });
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/ipp') => {
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    let requestId = 0; // echoed back so the client can match the answer
    let requestVersion = 0x0200; // answered with the client's version
    try {
      if (!isLocalNetwork(req.socket.remoteAddress)) {
        return send(403, 'Local network only', 'text/plain');
      }
      if (req.url !== '/ipp/print') return send(404, 'Not found', 'text/plain');
      if (req.method !== 'POST') return send(405, 'Use POST for IPP', 'text/plain');
      const body = await readBody(req);
      if (body.length < 9) return send(400, respondError(0, STATUS.badRequest, 'Empty IPP request'));
      const request = parseRequest(body);
      requestId = request.requestId;
      requestVersion = request.version === 0x0101 ? 0x0101 : 0x0200;
      const response = Buffer.from(await handle(request, uriFor(req)));
      // Answer with the version the client asked for (RFC 8011 section 4.1.8): 1.1 or 2.0.
      response.writeUInt16BE(request.version === 0x0101 ? 0x0101 : 0x0200, 0);
      return send(200, response);
    } catch (err) {
      const status = err.status || 500;
      const ipp = err.ippStatus || (status === 404 ? STATUS.notFound : status >= 500 ? STATUS.serverError : STATUS.badRequest);
      if (status >= 500) console.error(`IPP error: ${err.message}`);
      const failure = respondError(requestId, ipp, err.message || 'Printer error');
      failure.writeUInt16BE(requestVersion, 0);
      return send(200, failure);
    }
  });

  return {
    server,
    listen(host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (server.closeAllConnections) server.closeAllConnections();
      });
    },
  };
}

/** A stable identifier for this printer, so the same computer keeps the same printer id. */
function printerIdFor(deviceId) {
  const hash = crypto.createHash('sha256').update(`printingpress:${deviceId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

module.exports = { createIppServer, parseRequest, encodeResponse, isLocalNetwork, printerIdFor, TAG, OP, STATUS };
