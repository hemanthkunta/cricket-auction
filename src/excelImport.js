import * as XLSX from 'xlsx';
import {
  ALLOWED_BATTING_STYLES,
  ALLOWED_BOWLING_STYLES,
  ALLOWED_ROLES,
  DomainError,
} from './db.js';

function normalizeHeaderKey(key) {
  return String(key || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIASES = {
  playerNo: [
    'playerid',
    'playerno',
    'id',
    'idno',
    'playercode',
    'code',
    'pplid',
    'regno',
    'registrationno',
    'serialno',
    'srno',
    'sno',
    'slno',
  ],
  name: [
    'playerfullname',
    'playername',
    'playersname',
    'membername',
    'candidatename',
    'participantname',
    'studentname',
    'cricketername',
    'player',
    'name',
    'fullname',
    'nameofplayer',
  ],
  fatherName: [
    'fathername',
    'fathersname',
    'father',
    'so',
    'guardian',
    'guardianname',
    'parentname',
  ],
  age: ['age', 'playerage', 'years'],
  role: ['role', 'playerrole', 'category', 'playingrole', 'position'],
  battingStyle: ['battingstyle', 'batting', 'batstyle', 'bat'],
  bowlingStyle: ['bowlingstyle', 'bowling', 'bowlstyle', 'bowl'],
  base: ['baseprice', 'base', 'basepricers', 'price', 'amount', 'startingprice'],
  photoLink: [
    'playerphoto',
    'playersphoto',
    'photos',
    'photo',
    'photourl',
    'photolink',
    'photourls',
    'passportphoto',
    'image',
    'images',
    'imageurl',
    'imagelink',
    'profilephoto',
    'picture',
    'pic',
    'url',
  ],
};

const ALL_KNOWN_ALIASES = new Set(Object.values(HEADER_ALIASES).flat());

function mapRowValues(rawObj) {
  const normalizedEntries = Object.entries(rawObj).map(([k, v]) => [normalizeHeaderKey(k), v]);
  const pick = (aliases) => {
    for (const alias of aliases) {
      const found = normalizedEntries.find(([k]) => k === alias);
      if (found && String(found[1] ?? '').trim() !== '') {
        return found[1];
      }
    }
    return '';
  };

  return {
    playerNo: pick(HEADER_ALIASES.playerNo),
    name: pick(HEADER_ALIASES.name),
    fatherName: pick(HEADER_ALIASES.fatherName),
    age: pick(HEADER_ALIASES.age),
    role: pick(HEADER_ALIASES.role),
    battingStyle: pick(HEADER_ALIASES.battingStyle),
    bowlingStyle: pick(HEADER_ALIASES.bowlingStyle),
    base: pick(HEADER_ALIASES.base),
    photoLink: pick(HEADER_ALIASES.photoLink),
  };
}

function normalizeRole(rawRole) {
  const s = String(rawRole || '').trim().toLowerCase();
  if (!s) return 'Batter';
  const exact = ALLOWED_ROLES.find((r) => r.toLowerCase() === s);
  if (exact) return exact;
  if (s.includes('wicket') || s === 'wk' || s.includes('keeper')) return 'Wicketkeeper';
  if (s.includes('all')) return 'All-rounder';
  if (s.includes('bowl')) return 'Bowler';
  if (s.includes('bat')) return 'Batter';
  return 'Batter';
}

function normalizeBattingStyle(rawStyle) {
  const s = String(rawStyle || '').trim().toLowerCase();
  if (!s) return '';
  const exact = ALLOWED_BATTING_STYLES.find((st) => st && st.toLowerCase() === s);
  if (exact) return exact;
  const isLeft = s.includes('left') || s === 'lhb';
  const isRight = s.includes('right') || s === 'rhb';
  if (s.includes('open')) return isLeft ? 'Left-hand opener' : 'Right-hand opener';
  if (s.includes('middle')) return isLeft ? 'Left-hand middle order' : 'Right-hand middle order';
  if (s.includes('finish')) return isLeft ? 'Left-hand finisher' : 'Right-hand finisher';
  if (isLeft) return 'Left-hand bat';
  if (isRight) return 'Right-hand bat';
  return '';
}

function normalizeBowlingStyle(rawStyle) {
  const s = String(rawStyle || '').trim().toLowerCase();
  if (!s) return '';
  const exact = ALLOWED_BOWLING_STYLES.find((st) => st && st.toLowerCase() === s);
  if (exact) return exact;
  if (s === 'none' || s === 'na' || s === 'n/a' || s.includes('does not') || s.includes('no bowl')) {
    return 'None / Does not bowl';
  }
  const isLeft = s.includes('left') || s.startsWith('la');
  const isRight = s.includes('right') || s.startsWith('ra');
  if (s.includes('chinaman') || s.includes('unorthodox')) return 'Left-arm unorthodox';
  if (s.includes('orthodox') || (isLeft && s.includes('spin'))) return 'Left-arm orthodox';
  if (s.includes('leg')) return 'Right-arm leg-break';
  if (s.includes('off') || s.includes('spin')) return 'Right-arm off-break';
  if (s.includes('fast') || s.includes('pace')) return isLeft ? 'Left-arm fast' : 'Right-arm fast';
  if (s.includes('medium') || s.includes('med')) return isLeft ? 'Left-arm medium' : 'Right-arm medium';
  if (isLeft) return 'Left-arm medium';
  if (isRight) return 'Right-arm medium';
  return '';
}

function normalizeBasePrice(rawBase) {
  const cleaned = String(rawBase ?? '')
    .replace(/[₹,\s]/g, '')
    .replace(/^rs\.?/i, '');
  if (!cleaned) return 300;
  const n = Math.trunc(Number(cleaned));
  if (!Number.isFinite(n) || n < 0) return 300;
  return n;
}

function normalizeAge(rawAge) {
  const s = String(rawAge ?? '').trim();
  if (!s) return '';
  const match = s.match(/\d+/);
  if (!match) return '';
  const n = Number(match[0]);
  if (!Number.isInteger(n) || n < 5 || n > 99) return '';
  return n;
}

function normalizePlayerNoCell(rawNo) {
  const s = String(rawNo ?? '').trim();
  if (!s || /^(-+|na|n\/a|none|nil)$/i.test(s)) return '';
  const stripped = s.replace(/^(ppl\s*-?|#)/i, '').trim();
  if (/^\d+$/.test(stripped)) {
    const n = Number(stripped);
    if (n >= 1 && n <= 999999) {
      return `PPL${String(n).padStart(3, '0')}`;
    }
  }
  return s;
}

function normalizeNameForDedup(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function findHeaderRowIndex(aoa) {
  let bestIdx = -1;
  let bestScore = 0;
  const maxScan = Math.min(10, aoa.length);
  for (let r = 0; r < maxScan; r += 1) {
    const row = aoa[r] || [];
    const normalizedCells = row.map((cell) => normalizeHeaderKey(cell)).filter(Boolean);
    const matched = normalizedCells.filter((k) => ALL_KNOWN_ALIASES.has(k));
    const hasNameCol = matched.some((k) => HEADER_ALIASES.name.includes(k));
    const score = matched.length + (hasNameCol ? 1 : 0);
    if (matched.length >= 2 && hasNameCol && score > bestScore) {
      bestScore = score;
      bestIdx = r;
    } else if (bestIdx === -1 && matched.length >= 1 && hasNameCol) {
      bestScore = score;
      bestIdx = r;
    }
  }
  return bestIdx;
}

function parseSingleSheet(sheet, sheetName, isMultiSheet) {
  const ref = sheet['!ref'];
  if (!ref) return [];
  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!aoa.length) return [];

  const headerIdx = findHeaderRowIndex(aoa);
  if (headerIdx < 0) return [];

  const range = XLSX.utils.decode_range(ref);
  const headerRow = aoa[headerIdx] || [];
  const headersByCol = new Map();
  for (let c = 0; c < headerRow.length; c += 1) {
    const h = String(headerRow[c] ?? '').trim();
    if (h) headersByCol.set(c, h);
  }

  const parsed = [];
  for (let r = headerIdx + 1; r < aoa.length; r += 1) {
    const rawArr = aoa[r] || [];
    const rawObj = {};
    let hasAnyValue = false;
    const hyperlinkByHeader = {};

    for (const [c, headerName] of headersByCol.entries()) {
      const val = rawArr[c] ?? '';
      if (String(val).trim() !== '') hasAnyValue = true;
      rawObj[headerName] = val;

      const sheetCell = sheet[XLSX.utils.encode_cell({ r: range.s.r + r, c: range.s.c + c })];
      if (sheetCell?.l?.Target) {
        hasAnyValue = true;
        hyperlinkByHeader[normalizeHeaderKey(headerName)] = sheetCell.l.Target;
      }
    }

    if (!hasAnyValue) continue;

    const mapped = mapRowValues(rawObj);
    for (const alias of HEADER_ALIASES.photoLink) {
      if (hyperlinkByHeader[alias]) {
        mapped.photoLink = hyperlinkByHeader[alias];
        break;
      }
    }

    const rowNumber = range.s.r + r + 1;
    parsed.push({
      sheetName,
      rowNumber,
      rowLabel: isMultiSheet ? `${sheetName} row ${rowNumber}` : `Row ${rowNumber}`,
      playerNo: normalizePlayerNoCell(mapped.playerNo),
      name: String(mapped.name ?? '').trim(),
      fatherName: String(mapped.fatherName ?? '').trim(),
      age: normalizeAge(mapped.age),
      role: normalizeRole(mapped.role),
      battingStyle: normalizeBattingStyle(mapped.battingStyle),
      bowlingStyle: normalizeBowlingStyle(mapped.bowlingStyle),
      base: normalizeBasePrice(mapped.base),
      photoLink: String(mapped.photoLink ?? '').trim(),
    });
  }

  return parsed;
}

/**
 * Parses an uploaded Excel (.xlsx/.xls) or CSV buffer into normalized player rows.
 * Reads across all worksheets with valid player headers, extracts photo hyperlinks,
 * and merges duplicate player rows appearing across multiple tabs.
 * @param {Buffer} fileBuffer
 */
export function parseExcelPlayers(fileBuffer) {
  if (!fileBuffer?.length) {
    throw new DomainError('Uploaded spreadsheet is empty.');
  }

  let workbook;
  try {
    workbook = XLSX.read(fileBuffer, { type: 'buffer' });
  } catch {
    throw new DomainError('Could not read spreadsheet. Please upload a valid .xlsx, .xls, or .csv file.');
  }

  if (!workbook.SheetNames.length) {
    throw new DomainError('Spreadsheet contains no worksheets.');
  }

  const isMultiSheet = workbook.SheetNames.length > 1;
  const allRows = [];
  const sheetsUsed = new Set();

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const sheetRows = parseSingleSheet(sheet, sheetName, isMultiSheet);
    if (sheetRows.length) {
      sheetsUsed.add(sheetName);
      allRows.push(...sheetRows);
    }
  }

  if (!allRows.length) {
    throw new DomainError(
      'Spreadsheet has no readable player rows. Check that column headers (e.g. Player Name) are present.'
    );
  }

  // Merge exact same player appearing across multiple tabs (preserving photo links & richer details)
  const deduped = [];
  const byCodeAndName = new Map();
  const byNameOnly = new Map();

  for (const row of allRows) {
    const normName = normalizeNameForDedup(row.name);
    if (!normName) {
      deduped.push(row);
      continue;
    }

    const codeKey = row.playerNo ? `${row.playerNo.toUpperCase()}::${normName}` : '';
    const existing =
      (codeKey && byCodeAndName.get(codeKey)) ||
      (!row.playerNo ? byNameOnly.get(normName) : null);

    if (existing) {
      if (!existing.photoLink && row.photoLink) existing.photoLink = row.photoLink;
      if (!existing.fatherName && row.fatherName) existing.fatherName = row.fatherName;
      if (existing.age === '' && row.age !== '') existing.age = row.age;
      if (!existing.battingStyle && row.battingStyle) existing.battingStyle = row.battingStyle;
      if (!existing.bowlingStyle && row.bowlingStyle) existing.bowlingStyle = row.bowlingStyle;
      continue;
    }

    row.sheetCount = sheetsUsed.size;
    deduped.push(row);
    if (codeKey) byCodeAndName.set(codeKey, row);
    if (!byNameOnly.has(normName)) byNameOnly.set(normName, row);
  }

  return deduped;
}

/**
 * Builds a sample .xlsx template buffer with the expected player import columns.
 */
export function buildTemplateWorkbookBuffer() {
  const rows = [
    {
      'Player ID': 'PPL001',
      'Player Name': 'Virat Sample',
      'Father Name': 'Prem Sample',
      Age: 24,
      Role: 'Batter',
      'Batting Style': 'Right-hand bat',
      'Bowling Style': 'Right-arm medium',
      'Base Price': 300,
      Photos: 'https://example.com/player-photo.jpg',
    },
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Players');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function mapPlayerToExportRow(player, teamNameMap) {
  return {
    'Player ID':
      player.playerCode || (player.playerNo ? `PPL${String(player.playerNo).padStart(3, '0')}` : ''),
    'Player Name': player.name || '',
    'Father Name': player.fatherName || '',
    Age: player.age ?? '',
    Role: player.role || '',
    'Batting Style': player.battingStyle || '',
    'Bowling Style': player.bowlingStyle || '',
    'Base Price': player.base ?? 0,
    Status: player.status || '',
    Franchise: teamNameMap.get(player.teamId) || '',
    'Final Bid': player.finalBid || 0,
    'Sold At': player.soldAt || '',
  };
}

function appendSheetFromRows(wb, sheetName, rows, emptyHeaders) {
  const ws = rows.length ? XLSX.utils.json_to_sheet(rows) : XLSX.utils.aoa_to_sheet([emptyHeaders]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
}

/**
 * Builds an .xlsx export workbook containing summary counts, players filtered by status
 * ('all' | 'sold' | 'unsold' | 'pending'), and franchise purse totals when exporting all data.
 * @param {object} state
 * @param {'all'|'sold'|'unsold'|'pending'} [statusFilter]
 */
export function buildAuctionExportWorkbookBuffer(state, statusFilter = 'all') {
  const filter = String(statusFilter || 'all').trim().toLowerCase();
  const players = Array.isArray(state?.players) ? state.players : [];
  const teams = Array.isArray(state?.teams) ? state.teams : [];
  const teamNameMap = new Map(teams.map((t) => [t.id, t.name]));

  const playerHeaders = [
    'Player ID',
    'Player Name',
    'Father Name',
    'Age',
    'Role',
    'Batting Style',
    'Bowling Style',
    'Base Price',
    'Status',
    'Franchise',
    'Final Bid',
    'Sold At',
  ];

  const sold = players.filter((p) => p.status === 'Sold');
  const unsold = players.filter((p) => p.status === 'Unsold');
  const pending = players.filter((p) => p.status === 'Pending');
  const totalSpend = sold.reduce((sum, p) => sum + Number(p.finalBid || 0), 0);

  const wb = XLSX.utils.book_new();

  if (filter === 'sold' || filter === 'unsold' || filter === 'pending') {
    const subset = filter === 'sold' ? sold : filter === 'unsold' ? unsold : pending;
    const sheetTitle =
      filter === 'sold' ? 'Sold Members' : filter === 'unsold' ? 'Unsold Members' : 'Pending Members';
    appendSheetFromRows(
      wb,
      sheetTitle,
      subset.map((p) => mapPlayerToExportRow(p, teamNameMap)),
      playerHeaders
    );
  } else {
    const summaryRows = [
      { Metric: 'Total Registered Players', Count: players.length },
      { Metric: 'Total Sold Members', Count: sold.length },
      { Metric: 'Total Unsold Members', Count: unsold.length },
      { Metric: 'Total Pending Members', Count: pending.length },
      { Metric: 'Total Auction Spend', Count: totalSpend },
      { Metric: 'Total Franchises', Count: teams.length },
    ];
    appendSheetFromRows(wb, 'Summary', summaryRows, ['Metric', 'Count']);
    appendSheetFromRows(
      wb,
      'All Players',
      players.map((p) => mapPlayerToExportRow(p, teamNameMap)),
      playerHeaders
    );
    appendSheetFromRows(
      wb,
      'Sold Members',
      sold.map((p) => mapPlayerToExportRow(p, teamNameMap)),
      playerHeaders
    );
    appendSheetFromRows(
      wb,
      'Unsold Members',
      unsold.map((p) => mapPlayerToExportRow(p, teamNameMap)),
      playerHeaders
    );
    appendSheetFromRows(
      wb,
      'Pending Members',
      pending.map((p) => mapPlayerToExportRow(p, teamNameMap)),
      playerHeaders
    );

    const franchiseRows = teams.map((t) => {
      const boughtCount = sold.filter((p) => p.teamId === t.id).length;
      return {
        Franchise: t.name,
        'Starting Purse': t.purse,
        Spent: t.spent,
        'Remaining Purse': t.purse - t.spent,
        'Players Bought': boughtCount,
      };
    });
    appendSheetFromRows(wb, 'Franchises', franchiseRows, [
      'Franchise',
      'Starting Purse',
      'Spent',
      'Remaining Purse',
      'Players Bought',
    ]);
  }

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
