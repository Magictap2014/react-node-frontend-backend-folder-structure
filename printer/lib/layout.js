// Page geometry used to draw the test print. Copied from backend/src/printing/printConfigStore.js
// (resolvePaper, resolveBands, resolveLogicalArea) so the driver runs without the backend.
// Keep the two in step if the layout rules change.

const { PAPER_BY_ID } = require('./paperCatalog');

const PRECISION = 1e-6; // 1 nm, the finest unit the UI exposes
const round = (n) => Math.round(n / PRECISION) * PRECISION;

function resolvePaper(paper) {
  const preset = paper.id === 'CUSTOM' ? null : PAPER_BY_ID.get(paper.id);
  const portraitW = preset ? preset.width : paper.width;
  const portraitH = preset ? preset.height : paper.height;
  return paper.orientation === 'landscape' ? { width: portraitH, height: portraitW } : { width: portraitW, height: portraitH };
}

/** Frame (margin + padding), header/footer bands and content area, in mm from the paper's top-left. */
function resolveBands(config, size) {
  const { margin: m, padding: p, header, footer } = config;
  const frame = {
    x: round(m.left + p.left),
    y: round(m.top + p.top),
    width: round(size.width - m.left - m.right - p.left - p.right),
    height: round(size.height - m.top - m.bottom - p.top - p.bottom),
  };
  const headerOn = Boolean(header.enabled);
  const footerOn = Boolean(footer.enabled);
  const headerTotal = headerOn ? header.height + header.gap : 0;
  const footerTotal = footerOn ? footer.height + footer.gap : 0;
  return {
    frame,
    header: headerOn ? { x: frame.x, y: frame.y, width: frame.width, height: header.height } : null,
    footer: footerOn ? { x: frame.x, y: round(frame.y + frame.height - footer.height), width: frame.width, height: footer.height } : null,
    content: {
      x: frame.x,
      y: round(frame.y + headerTotal),
      width: frame.width,
      height: round(frame.height - headerTotal - footerTotal),
    },
  };
}

/** Logical (printable content) area in mm from the paper's top-left corner. */
function resolveLogicalArea(config) {
  const paper = resolvePaper(config.paper);
  if (config.logical && config.logical.mode === 'custom') return { ...config.logical };
  return { ...resolveBands(config, paper).content, mode: 'auto' };
}

module.exports = { resolvePaper, resolveBands, resolveLogicalArea };
