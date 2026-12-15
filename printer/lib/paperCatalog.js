// Physical page catalog. All sizes are PORTRAIT width x height in millimetres.
// The frontend fetches this list from GET /api/print/papers, so this is the single source of truth.

const IN = 25.4;
// Imperial dimensions (inches) converted to mm, rounded to 0.1 mm.
const inch = (w, h) => ({ width: Math.round(w * IN * 10) / 10, height: Math.round(h * IN * 10) / 10 });

const series = (prefix, group, dims, labelPrefix = prefix) =>
  dims.map(([w, h], i) => ({ id: `${prefix}${i}`, group, label: `${labelPrefix}${i}`, width: w, height: h }));

const ISO_A = [[841, 1189], [594, 841], [420, 594], [297, 420], [210, 297], [148, 210], [105, 148], [74, 105], [52, 74], [37, 52], [26, 37]];
const ISO_B = [[1000, 1414], [707, 1000], [500, 707], [353, 500], [250, 353], [176, 250], [125, 176], [88, 125], [62, 88], [44, 62], [31, 44]];
const ISO_C = [[917, 1297], [648, 917], [458, 648], [324, 458], [229, 324], [162, 229], [114, 162], [81, 114], [57, 81], [40, 57], [28, 40]];
const JIS_B = [[1030, 1456], [728, 1030], [515, 728], [364, 515], [257, 364], [182, 257], [128, 182], [91, 128], [64, 91], [45, 64], [32, 45]];
const RA = [[860, 1220], [610, 860], [430, 610], [305, 430], [215, 305]];
const SRA = [[900, 1280], [640, 900], [450, 640], [320, 450], [225, 320]];

const PAPERS = [
  ...series('A', 'ISO A', ISO_A),
  ...series('B', 'ISO B', ISO_B),
  ...series('C', 'ISO C', ISO_C),
  ...series('JISB', 'JIS B', JIS_B, 'JIS B'),
  ...series('RA', 'RA / SRA', RA),
  ...series('SRA', 'RA / SRA', SRA),

  // North America & imperial
  { id: 'LETTER', group: 'North America', label: 'Letter (8.5×11 in)', width: 215.9, height: 279.4 },
  { id: 'LEGAL', group: 'North America', label: 'Legal (8.5×14 in)', width: 215.9, height: 355.6 },
  { id: 'TABLOID', group: 'North America', label: 'Tabloid / Ledger (11×17 in)', width: 279.4, height: 431.8 },
  { id: 'STATEMENT', group: 'North America', label: 'Statement / Half-letter (5.5×8.5 in)', width: 139.7, height: 215.9 },
  { id: 'EXECUTIVE', group: 'North America', label: 'Executive (7.25×10.5 in)', width: 184.15, height: 266.7 },
  { id: 'FOOLSCAP', group: 'North America', label: 'Foolscap (8×13 in)', width: 203.2, height: 330.2 },
  { id: 'FOLIO', group: 'North America', label: 'Folio (8.5×13 in)', width: 215.9, height: 330.2 },
  { id: 'GOVT_LETTER', group: 'North America', label: 'Government Letter (8×10.5 in)', width: 203.2, height: 266.7 },
  { id: 'GOVT_LEGAL', group: 'North America', label: 'Government Legal (8×13 in)', width: 203.2, height: 330.2 },
  { id: 'QUARTO', group: 'North America', label: 'Quarto (8×10 in)', width: 203.2, height: 254 },

  // Envelopes
  { id: 'ENV_DL', group: 'Envelope', label: 'DL (110×220 mm)', width: 110, height: 220 },
  { id: 'ENV_C4', group: 'Envelope', label: 'C4 (229×324 mm)', width: 229, height: 324 },
  { id: 'ENV_C5', group: 'Envelope', label: 'C5 (162×229 mm)', width: 162, height: 229 },
  { id: 'ENV_C6', group: 'Envelope', label: 'C6 (114×162 mm)', width: 114, height: 162 },
  { id: 'ENV_C6_5', group: 'Envelope', label: 'C6/C5 (114×229 mm)', width: 114, height: 229 },
  { id: 'ENV_MONARCH', group: 'Envelope', label: 'Monarch (3⅞×7½ in)', ...inch(3.875, 7.5) },
  { id: 'ENV_10', group: 'Envelope', label: 'No. 10 commercial (4⅛×9½ in)', ...inch(4.125, 9.5) },
  { id: 'ENV_9', group: 'Envelope', label: 'No. 9 (3⅞×8⅞ in)', ...inch(3.875, 8.875) },
  { id: 'ENV_6_3_4', group: 'Envelope', label: 'No. 6¾ (3⅝×6½ in)', ...inch(3.625, 6.5) },
  { id: 'ENV_KAKU2', group: 'Envelope', label: 'Kaku 2 (240×332 mm)', width: 240, height: 332 },
  { id: 'ENV_CHOU3', group: 'Envelope', label: 'Chou 3 (120×235 mm)', width: 120, height: 235 },

  // Photo
  { id: 'PHOTO_3_5X5', group: 'Photo', label: 'Photo 3.5×5 in', ...inch(3.5, 5) },
  { id: 'PHOTO_4X6', group: 'Photo', label: 'Photo 4×6 in', ...inch(4, 6) },
  { id: 'PHOTO_5X7', group: 'Photo', label: 'Photo 5×7 in', ...inch(5, 7) },
  { id: 'PHOTO_6X8', group: 'Photo', label: 'Photo 6×8 in', ...inch(6, 8) },
  { id: 'PHOTO_8X10', group: 'Photo', label: 'Photo 8×10 in', ...inch(8, 10) },
  { id: 'PHOTO_11X14', group: 'Photo', label: 'Photo 11×14 in', ...inch(11, 14) },
  { id: 'PHOTO_16X20', group: 'Photo', label: 'Photo 16×20 in', ...inch(16, 20) },
  { id: 'PASSPORT', group: 'Photo', label: 'Passport photo (35×45 mm)', width: 35, height: 45 },

  // Index & cards
  { id: 'INDEX_3X5', group: 'Card', label: 'Index card 3×5 in', ...inch(3, 5) },
  { id: 'INDEX_4X6', group: 'Card', label: 'Index card 4×6 in', ...inch(4, 6) },
  { id: 'INDEX_5X8', group: 'Card', label: 'Index card 5×8 in', ...inch(5, 8) },
  { id: 'CARD_US', group: 'Card', label: 'Business card US (3.5×2 in)', width: 88.9, height: 50.8 },
  { id: 'CARD_EU', group: 'Card', label: 'Business card EU (85×55 mm)', width: 85, height: 55 },
];

// Every id must be unique; catch accidental duplicates at startup.
const ids = PAPERS.map((p) => p.id);
if (new Set(ids).size !== ids.length) throw new Error('Duplicate paper id in paperCatalog');

const PAPER_BY_ID = new Map(PAPERS.map((p) => [p.id, p]));

module.exports = { PAPERS, PAPER_BY_ID };
