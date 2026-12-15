// Renders a one-page PDF that mirrors the live page preview on the setup screen (physical page, margin
// hatching, padding ring, header/footer bands, logical area, guides and test content), at real paper size,
// and submits it to an installed CUPS queue with `lp`. Only the layers that are switched on in the preview
// are printed. All text is sized to fit inside its own region.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { resolvePaper, resolveBands, resolveLogicalArea } = require('./layout');

const PT_PER_MM = 72 / 25.4;
const MIN_FONT = 4; // pt, smallest text we still print
const LINE = 1.2; // line box height as a multiple of font size
const ASCENT = 0.95; // baseline offset from the top of a line box, as a multiple of font size
const TITLE_SCALE = 1.3; // the first line of the test block is a heading

// Same palette as the live preview (frontend/src/index.css). Tints are the colour blended onto white paper.
const PALETTE = {
  coral: [233, 78, 63],
  gold: [232, 196, 104],
  sky: [91, 141, 239],
  violet: [180, 140, 242],
  mint: [79, 209, 165],
  navy: [13, 20, 37],
  ink: [38, 38, 38],
};
const LAYER_IDS = ['margin', 'padding', 'header', 'footer', 'logical', 'dummy'];

const tint = (name, alpha) => rgb(...PALETTE[name].map((v) => (v * alpha + 255 * (1 - alpha)) / 255));
const solid = (name) => rgb(...PALETTE[name].map((v) => v / 255));
const INK = rgb(0.15, 0.15, 0.15);
const WHITE = rgb(1, 1, 1);

/** Layers to print. Anything not sent is treated as visible, which matches the preview's default. */
function normalizeLayers(input) {
  const out = {};
  for (const id of LAYER_IDS) out[id] = !input || typeof input[id] !== 'boolean' ? true : input[id];
  return out;
}

/** Splits a rect into the four strips between an outer rect and the inner rect it contains. */
function strips(outer, inner) {
  const innerBottom = inner.y + inner.height;
  const innerRight = inner.x + inner.width;
  const outerBottom = outer.y + outer.height;
  const outerRight = outer.x + outer.width;
  return {
    top: { x: outer.x, y: outer.y, width: outer.width, height: inner.y - outer.y },
    bottom: { x: outer.x, y: innerBottom, width: outer.width, height: outerBottom - innerBottom },
    left: { x: outer.x, y: inner.y, width: inner.x - outer.x, height: inner.height },
    right: { x: innerRight, y: inner.y, width: outerRight - innerRight, height: inner.height },
  };
}

async function buildTestPdf(config, layersInput, testContent) {
  const show = normalizeLayers(layersInput);
  const paper = resolvePaper(config.paper);
  const logical = resolveLogicalArea(config);
  const bands = resolveBands(config, paper);
  const { margin: m, padding: p } = config;

  const pdf = await PDFDocument.create();
  const page = pdf.addPage([paper.width * PT_PER_MM, paper.height * PT_PER_MM]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const H = paper.height;

  // Layout is in mm from the paper's top-left; pdf-lib measures points from the bottom-left.
  const toPdfRect = (r) => ({
    x: r.x * PT_PER_MM,
    y: (H - r.y - r.height) * PT_PER_MM,
    width: r.width * PT_PER_MM,
    height: r.height * PT_PER_MM,
  });
  const box = (r, { fill, border, borderWidth = 0.5, dash } = {}) =>
    page.drawRectangle({
      ...toPdfRect(r),
      color: fill,
      borderColor: border,
      borderWidth: border ? borderWidth : 0,
      borderDashArray: dash,
    });
  const line = (x1, y1, x2, y2, color, thicknessMm) =>
    page.drawLine({
      start: { x: x1 * PT_PER_MM, y: (H - y1) * PT_PER_MM },
      end: { x: x2 * PT_PER_MM, y: (H - y2) * PT_PER_MM },
      color,
      thickness: thicknessMm * PT_PER_MM,
    });

  /** Labelled tag like the preview's guide chips. (x, y) is the centre, the right end, or the top-left, per anchor. */
  const chip = (value, x, y, color, { anchor = 'center', textColor = WHITE, maxSize = 6.5 } = {}) => {
    const s = maxSize;
    const wPt = font.widthOfTextAtSize(value, s) + 4;
    const hPt = s * 1.6;
    let left = x * PT_PER_MM;
    let top = y * PT_PER_MM;
    if (anchor === 'center') { left -= wPt / 2; top -= hPt / 2; }
    if (anchor === 'right') { left -= wPt; top -= hPt / 2; }
    left = Math.min(Math.max(left, 0), paper.width * PT_PER_MM - wPt);
    top = Math.min(Math.max(top, 0), H * PT_PER_MM - hPt);
    page.drawRectangle({ x: left, y: H * PT_PER_MM - top - hPt, width: wPt, height: hPt, color, borderWidth: 0 });
    page.drawText(value, { x: left + 2, y: H * PT_PER_MM - top - hPt + (hPt - s * 0.72) / 2, size: s, font, color: textColor });
  };

  /** Diagonal stripes clipped to a rect, like the preview's hatched margin. */
  const hatch = (r, color) => {
    const spacing = 2.2; // mm between stripes, measured across the stripe
    const stroke = spacing / 2;
    const step = spacing * Math.SQRT2; // spacing along x for lines of slope 1
    for (let c = r.x - (r.y + r.height); c <= r.x + r.width - r.y; c += step) {
      // Line: y = x - c. Keep the part whose x and y both lie inside the rect.
      const xa = Math.max(r.x, r.y + c);
      const xb = Math.min(r.x + r.width, r.y + r.height + c);
      if (xa >= xb) continue;
      line(xa, xa - c, xb, xb - c, color, stroke);
    }
  };

  /** Largest font size (<= maxSize) at which `value` fits a box of the given size in points. 0 if none does. */
  const fitSize = (value, widthPt, heightPt, maxSize) => {
    for (let s = maxSize; s >= MIN_FONT; s -= 0.5) {
      if (font.widthOfTextAtSize(value, s) <= widthPt && s * LINE <= heightPt) return s;
    }
    return 0;
  };

  /** Writes the first candidate text that fits the rect, centred vertically, aligned horizontally. */
  const drawFit = (r, candidates, { align = 'center', maxSize = 9, color = INK } = {}) => {
    const widthPt = r.width * PT_PER_MM - 2;
    const heightPt = r.height * PT_PER_MM;
    for (const value of candidates) {
      const s = fitSize(value, widthPt, heightPt, maxSize);
      if (!s) continue;
      const w = font.widthOfTextAtSize(value, s);
      const left = r.x * PT_PER_MM + 1;
      const x = align === 'left' ? left : align === 'right' ? left + widthPt - w : left + (widthPt - w) / 2;
      const top = r.y * PT_PER_MM + (heightPt - s * LINE) / 2;
      page.drawText(value, { x, y: H * PT_PER_MM - top - s * ASCENT, size: s, font, color });
      return true;
    }
    return false;
  };

  /** Writes a heading and body lines as one centred block. Shrinks the whole block until it fits the rect. */
  const drawBlock = (r, lines, maxSize = 14) => {
    const widthPt = r.width * PT_PER_MM - 4;
    const heightPt = r.height * PT_PER_MM - 4;
    let size = 0;
    for (let s = maxSize; s >= MIN_FONT; s -= 0.5) {
      const widest = Math.max(
        font.widthOfTextAtSize(lines[0], s * TITLE_SCALE),
        ...lines.slice(1).map((text) => font.widthOfTextAtSize(text, s)),
      );
      const totalH = s * TITLE_SCALE * LINE + (lines.length - 1) * s * LINE;
      if (widest <= widthPt && totalH <= heightPt) {
        size = s;
        break;
      }
    }
    if (!size) return;
    const totalH = size * TITLE_SCALE * LINE + (lines.length - 1) * size * LINE;
    let cursor = r.y * PT_PER_MM + (r.height * PT_PER_MM - totalH) / 2;
    lines.forEach((text, i) => {
      const s = i === 0 ? size * TITLE_SCALE : size;
      const w = font.widthOfTextAtSize(text, s);
      const x = r.x * PT_PER_MM + (r.width * PT_PER_MM - w) / 2;
      page.drawText(text, { x, y: H * PT_PER_MM - cursor - s * ASCENT, size: s, font, color: INK });
      cursor += s * LINE;
    });
  };

  const paperRect = { x: 0, y: 0, width: paper.width, height: paper.height };
  const printable = { x: m.left, y: m.top, width: paper.width - m.left - m.right, height: paper.height - m.top - m.bottom };
  const frame = bands.frame;
  const autoContent = bands.content;
  const printableRight = printable.x + printable.width;
  const printableBottom = printable.y + printable.height;

  // 1. Margin: diagonal hatching outside the printable area, with the dashed printable boundary.
  if (show.margin) {
    for (const r of Object.values(strips(paperRect, printable))) {
      if (r.width > 0 && r.height > 0) hatch(r, tint('coral', 0.28));
    }
    box(printable, { border: solid('navy'), borderWidth: 0.2, dash: [2, 2] });
  }

  // 2. Padding ring: printable area in padding colour, with the frame left white.
  if (show.padding) {
    box(printable, { fill: tint('gold', 0.8) });
    box(frame, { fill: WHITE });
  }

  // 3. Header and footer bands with their text.
  for (const [id, band, cfg, fallback] of [
    ['header', bands.header, config.header, 'Header'],
    ['footer', bands.footer, config.footer, 'Footer'],
  ]) {
    if (!band || !show[id]) continue;
    const name = id === 'header' ? 'sky' : 'violet';
    box(band, { fill: tint(name, 0.15), border: solid(name), borderWidth: 0.4, dash: [2, 2] });
    drawFit(band, [(cfg.text || '').trim() || fallback], { align: cfg.align, maxSize: 10 });
  }

  // 4. Logical print area, outlined as in the preview, with its "Print area" tag. A custom area also shows the automatic content box.
  if (show.logical) {
    if (config.logical.mode === 'custom') box(autoContent, { border: rgb(0.6, 0.6, 0.6), borderWidth: 0.3, dash: [2, 2] });
    box(logical, { border: solid('navy'), borderWidth: 0.6 });
    chip('Print area', logical.x + 0.8, logical.y + 0.8, rgb(0.96, 0.95, 0.93), { textColor: solid('navy'), anchor: 'topLeft', maxSize: 6.5 });
  }

  // 5. Test content: the dropped file's area (as in the preview, shown by name since the file itself is not sent), then the test block.
  if (show.dummy && testContent && testContent.rect) {
    const r = testContent.rect;
    const area = {
      x: logical.x + Number(r.x || 0),
      y: logical.y + Number(r.y || 0),
      width: Number(r.width) || 0,
      height: Number(r.height) || 0,
    };
    if (area.width > 0 && area.height > 0) {
      // Darker green than the screen mint so the border and label still show on paper. Border is 1.5pt (about 0.5mm).
      const green = rgb(0.06, 0.55, 0.38);
      box(area, { fill: tint('mint', 0.3), border: green, borderWidth: 1.5, dash: [4, 2] });
      chip(`Test content: ${String(testContent.name || '').slice(0, 60)}`, area.x + 0.8, area.y + 0.8, green, { anchor: 'topLeft', maxSize: 7 });
    }
  }
  if (show.dummy) {
    drawBlock(logical, [
      'Printer setup test',
      `Paper ${paper.width} x ${paper.height} mm`,
      `Logical area x=${logical.x} y=${logical.y} w=${logical.width} h=${logical.height} mm`,
      `Margin T${m.top} R${m.right} B${m.bottom} L${m.left} mm`,
      `Padding T${p.top} R${p.right} B${p.bottom} L${p.left} mm`,
    ]);
  }

  // 6. Guides: edge lines of each region in its colour, plus the same labelled chips the preview shows.
  // orient 'v': vertical line at x = pos. 'h': horizontal line at y = pos.
  const guide = (name, color, value, orient, pos, chipX, chipY, opts) => {
    if (orient === 'v') line(pos, 0, pos, paper.height, solid(color), 0.5);
    else line(0, pos, paper.width, pos, solid(color), 0.5);
    chip(`${name} ${value} mm`, chipX, chipY, solid(color), opts);
  };
  const frameRight = frame.x + frame.width;
  const frameBottom = frame.y + frame.height;
  if (show.margin) {
    guide('ML', 'coral', m.left, 'v', printable.x, printable.x / 2, paper.height * 0.3);
    guide('MR', 'coral', m.right, 'v', printableRight, printableRight + m.right / 2, paper.height * 0.3);
    guide('MT', 'coral', m.top, 'h', printable.y, paper.width / 2, printable.y / 2);
    guide('MB', 'coral', m.bottom, 'h', printableBottom, paper.width / 2, printableBottom + m.bottom / 2);
  }
  if (show.padding) {
    guide('PL', 'gold', p.left, 'v', frame.x, printable.x + p.left / 2, paper.height * 0.7);
    guide('PR', 'gold', p.right, 'v', frameRight, frameRight + p.right / 2, paper.height * 0.7);
    guide('PT', 'gold', p.top, 'h', frame.y, paper.width / 2, printable.y + p.top / 2);
    guide('PB', 'gold', p.bottom, 'h', frameBottom, paper.width / 2, frameBottom + p.bottom / 2);
  }
  if (show.header && bands.header) {
    const hb = bands.header.y + bands.header.height;
    guide('HDR', 'sky', config.header.height, 'h', hb, frame.x + frame.width - 1, bands.header.y + bands.header.height / 2, { anchor: 'right' });
  }
  if (show.footer && bands.footer) {
    guide('FTR', 'violet', config.footer.height, 'h', bands.footer.y, frame.x + frame.width - 1, bands.footer.y + bands.footer.height / 2, { anchor: 'right' });
  }

  // 7. Outline of the physical sheet, drawn last so it stays visible.
  box(paperRect, { border: solid('ink'), borderWidth: 0.6 });

  return Buffer.from(await pdf.save());
}

function lp(args) {
  return new Promise((resolve, reject) => {
    execFile('lp', args, { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || err.message || 'lp failed').trim()), { status: 502 }));
      resolve(String(stdout).trim());
    });
  });
}

async function submitTestPrint({ queueName, config, layers, testContent }) {
  const pdfBytes = await buildTestPdf(config, layers, testContent);
  const file = path.join(os.tmpdir(), `printer-test-${process.pid}-${Date.now()}.pdf`);
  fs.writeFileSync(file, pdfBytes);
  try {
    // print-scaling=none keeps the sheet at 100% so the printed size matches the paper size set up here.
    return await lp(['-d', queueName, '-t', 'Printer setup test', file]);
  } finally {
    fs.rm(file, () => {});
  }
}

module.exports = { buildTestPdf, submitTestPrint, normalizeLayers };
