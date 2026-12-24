#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');

const HOME = os.homedir();
const DEFAULT_CONFIG_PATH = path.join(HOME, '.config', 'orcaslicer-rpc', 'config.json');

const DEFAULT_CONFIG = {
  discord: {
    appId: '',
    largeImageKey: 'orcaslicer',
    largeImageText: 'OrcaSlicer {version}',
    smallImageKey: '',
    smallImageText: '',
    buttons: [],
  },
  pollIntervalMs: 5000,
  logTailBytes: 262144,
  printerStaleSeconds: 90,
  slicingTimeoutSeconds: 300,
  activityType: 0,
  preferPrinterWhenPrinting: true,
  showWhenIdle: false,
  timestampMode: 'process-start',
  useCountdownWhenPrinting: true,
  privacy: {
    hideProjectName: false,
    hidePrinterTelemetry: false,
  },
  orcaslicer: {
    configDir: path.join(HOME, '.config', 'OrcaSlicer'),
    logDir: path.join(HOME, '.config', 'OrcaSlicer', 'log'),
    backupBaseDir: '',
  },
  templates: {
    printing: {
      details: 'Printing on {printer}',
      state: '{percent}% · Layer {layer}/{totalLayers} · {remaining}',
      smallImageText: '{printer} · {nozzleTemp}°C/{bedTemp}°C · {filament}',
    },
    paused: {
      details: 'Paused on {printer}',
      state: '{percent}% · Layer {layer}/{totalLayers}',
      smallImageText: '{printer} · Paused',
    },
    preparing: {
      details: 'Preparing {printer}',
      state: '{nozzleTemp}°C/{bedTemp}°C · {filament}',
      smallImageText: '{printer} · Preparing',
    },
    slicing: {
      details: 'Slicing {project}',
      state: '{printer} · {layerHeight}mm · {filament}',
      smallImageText: 'OrcaSlicer {version}',
    },
    sliced: {
      details: '{project}',
      state: '{printer} · Est. {estTime} · {estWeight}g {filament}',
      smallImageText: 'Sliced · {layerHeight}mm · {estLayers} layers',
    },
    editing: {
      details: 'Editing {project}',
      state: '{printer} · {layerHeight}mm {filament}',
      smallImageText: 'OrcaSlicer {version}',
    },
    idle: {
      details: 'OrcaSlicer {version}',
      state: '{printer} · Idle',
      smallImageText: '',
    },
    appClosed: {
      details: 'OrcaSlicer',
      state: 'Not running',
      smallImageText: '',
    },
  },
};

const PRINTER_TYPE_NAMES = {
  N7: 'Bambu Lab P2S',
  C11: 'Bambu Lab P1P',
  C12: 'Bambu Lab P1S',
  C13: 'Bambu Lab X1E',
  BL_P001: 'Bambu Lab X1',
  BL_P002: 'Bambu Lab X1C',
  N1: 'Bambu Lab A1 mini',
  N2S: 'Bambu Lab A1',
  O1D: 'Bambu Lab H2D',
  O1S: 'Bambu Lab H2S',
};

const IPC_OP = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
};

function expandHome(p) {
  if (!p || typeof p !== 'string') return '';
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  const out = { ...base };
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function parseArgs(argv) {
  const args = {
    status: false,
    once: false,
    dryRun: false,
    configPath: process.env.ORCASLICER_RPC_CONFIG || DEFAULT_CONFIG_PATH,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status') args.status = true;
    else if (a === '--once') args.once = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '--config' && argv[i + 1]) {
      args.configPath = expandHome(argv[++i]);
    } else if (a.startsWith('--config=')) {
      args.configPath = expandHome(a.slice('--config='.length));
    }
  }
  return args;
}

function printHelp() {
  console.log(`Usage: orcaslicer-rpc [options]

Options:
  --status         Print detected OrcaSlicer state, Discord IPC socket, and rendered activity, then exit
  --dry-run        Run normally and print presence updates without sending to Discord
  --once           Connect to Discord, push one update, and exit
  --config <path>  Path to config JSON (default: ~/.config/orcaslicer-rpc/config.json)
  -h, --help       Show this help
`);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

class ConfigLoader {
  constructor(configPath) {
    this.configPath = configPath;
    this.mtimeMs = -1;
    this.config = deepMerge(DEFAULT_CONFIG, {});
    this.loadedFromFile = false;
    this.reload();
  }

  reload() {
    let next = deepMerge(DEFAULT_CONFIG, {});
    let changed = false;
    try {
      const stat = fs.statSync(this.configPath);
      if (stat.mtimeMs !== this.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        next = deepMerge(DEFAULT_CONFIG, raw);
        this.mtimeMs = stat.mtimeMs;
        this.loadedFromFile = true;
        changed = true;
      } else {
        next = this.config;
      }
    } catch {
      if (this.mtimeMs !== -1) {
        this.mtimeMs = -1;
        this.loadedFromFile = false;
        changed = true;
      }
    }

    if (process.env.ORCASLICER_RPC_APP_ID) {
      next.discord.appId = process.env.ORCASLICER_RPC_APP_ID.trim();
    }
    next.orcaslicer.configDir = expandHome(next.orcaslicer.configDir);
    next.orcaslicer.logDir = expandHome(next.orcaslicer.logDir);
    if (next.orcaslicer.backupBaseDir) {
      next.orcaslicer.backupBaseDir = expandHome(next.orcaslicer.backupBaseDir);
    }

    this.config = next;
    return changed;
  }
}

// --- Process Detection (/proc) ---

let cachedBootTimeSec = null;
function getBootTimeSec() {
  if (cachedBootTimeSec !== null) return cachedBootTimeSec;
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const m = stat.match(/^btime\s+(\d+)/m);
    if (m) cachedBootTimeSec = Number(m[1]);
  } catch {
    cachedBootTimeSec = Math.floor(Date.now() / 1000);
  }
  return cachedBootTimeSec || 0;
}

function getProcessStartTimeMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    // Field 22 (1-indexed) is starttime; after comm (field 2), index is 19.
    const startTicks = Number(fields[19]);
    if (!Number.isFinite(startTicks)) return null;
    const clkTck = 100;
    return Math.round((getBootTimeSec() + startTicks / clkTck) * 1000);
  } catch {
    return null;
  }
}

function detectOrcaSlicerProcess() {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }

  const candidates = [];
  const selfPid = process.pid;

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === selfPid) continue;

    let cmdlineRaw = '';
    try {
      cmdlineRaw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (!cmdlineRaw) continue;
    const args = cmdlineRaw.split('\0').filter(Boolean);
    if (args.length === 0) continue;

    const argv0Base = path.basename(args[0]).toLowerCase();
    let exePath = '';
    try {
      exePath = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      exePath = args[0];
    }
    const exeBase = path.basename(exePath).toLowerCase();

    // Ignore our own script or unrelated tools mentioning orcaslicer
    if (exeBase === 'node' || exeBase === 'bash' || exeBase === 'sh' || exeBase === 'python3' || exeBase === 'grep') {
      continue;
    }

    const isBinary =
      exeBase === 'orca-slicer' ||
      exeBase === 'orcaslicer' ||
      argv0Base === 'orca-slicer' ||
      argv0Base === 'orcaslicer';
    const isAppImage =
      !isBinary &&
      (exeBase.includes('orcaslicer') && exeBase.endsWith('.appimage') ||
        argv0Base.includes('orcaslicer') && argv0Base.endsWith('.appimage'));

    if (!isBinary && !isAppImage) continue;

    // Prefer the real inner binary over the AppImage wrapper process.
    const score = isBinary ? 2 : 1;
    candidates.push({
      pid,
      exePath,
      argv0: args[0],
      isAppImage,
      score,
      startTimeMs: getProcessStartTimeMs(pid) || Date.now(),
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.startTimeMs - b.startTimeMs);
  return candidates[0];
}

// --- Project / Slice Metadata ---

function readOrcaConf(configDir) {
  const conf = readJsonSafe(path.join(configDir, 'OrcaSlicer.conf'));
  if (!conf) return { version: '', printer: '', filament: '' };
  const app = conf.app || {};
  const presets = conf.presets || {};
  const version = typeof app.version === 'string' ? app.version.replace(/\.0$/, '') : '';
  const printerRaw = presets.machine || '';
  const filamentRaw = presets.filament || '';
  return {
    version,
    printer: cleanPrinterName(printerRaw),
    filament: cleanFilamentName(filamentRaw),
  };
}

function cleanPrinterName(name) {
  if (!name || typeof name !== 'string') return '';
  return name
    .replace(/\s+\d+(?:\.\d+)?\s+nozzle$/i, '')
    .trim();
}

function cleanFilamentName(name) {
  if (!name || typeof name !== 'string') return '';
  return name
    .replace(/\s*@.*$/, '')
    .replace(/^Bambu\s+/i, '')
    .trim();
}

function cleanProjectName(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const base = path.basename(filePath);
  return base.replace(/\.(3mf|stl|step|stp|obj|amf|gcode\.3mf|gcode)$/i, '').trim();
}

function formatDurationSeconds(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
  const sec = Math.round(totalSeconds);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function formatDurationMinutes(totalMinutes) {
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '';
  return formatDurationSeconds(totalMinutes * 60);
}

function findActiveBackupDir(pid, customBaseDir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const bases = customBaseDir
    ? [customBaseDir]
    : [
        path.join('/tmp', `orcaslicer_${uid}`, 'orcaslicer_model'),
        path.join(os.tmpdir(), `orcaslicer_${uid}`, 'orcaslicer_model'),
      ];

  const seen = new Set();
  let bestMatch = null;
  let bestAny = null;

  for (const base of bases) {
    if (seen.has(base)) continue;
    seen.add(base);
    let dayDirs;
    try {
      dayDirs = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const day of dayDirs) {
      if (!day.isDirectory()) continue;
      const dayPath = path.join(base, day.name);
      let sessionDirs;
      try {
        sessionDirs = fs.readdirSync(dayPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const s of sessionDirs) {
        if (!s.isDirectory()) continue;
        const full = path.join(dayPath, s.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          continue;
        }
        const entry = { path: full, name: s.name, mtimeMs };
        if (!bestAny || mtimeMs > bestAny.mtimeMs) bestAny = entry;
        if (pid && s.name.includes(`#${pid}#`)) {
          if (!bestMatch || mtimeMs > bestMatch.mtimeMs) bestMatch = entry;
        }
      }
    }
  }

  return (bestMatch || bestAny || {}).path || null;
}

function readBackupMetadata(backupDir) {
  if (!backupDir) return null;
  const meta = {
    backupDir,
    projectFile: '',
    projectName: '',
    printerModel: '',
    printerPreset: '',
    filamentType: '',
    filamentPreset: '',
    layerHeight: '',
    nozzleDiameter: '',
    hasSlicedGcode: false,
    estTimeSec: null,
    estLayers: null,
    estWeightG: null,
    estCost: null,
  };

  try {
    const origin = fs.readFileSync(path.join(backupDir, 'origin.txt'), 'utf8').trim();
    if (origin) {
      meta.projectFile = origin;
      meta.projectName = cleanProjectName(origin);
    }
  } catch {
    // ignore
  }

  const metaDir = path.join(backupDir, 'Metadata');

  // Project settings (_temp_3.config or Metadata/project_settings.config)
  const settingsCandidates = [
    path.join(backupDir, '_temp_3.config'),
    path.join(metaDir, 'project_settings.config'),
  ];
  for (const sc of settingsCandidates) {
    const d = readJsonSafe(sc);
    if (d && (d.printer_model || d.printer_settings_id)) {
      meta.printerModel = d.printer_model || '';
      meta.printerPreset = cleanPrinterName(d.printer_settings_id || '');
      const fType = Array.isArray(d.filament_type) ? d.filament_type[0] : d.filament_type;
      const fPreset = Array.isArray(d.filament_settings_id)
        ? d.filament_settings_id[0]
        : d.filament_settings_id;
      meta.filamentType = fType || '';
      meta.filamentPreset = cleanFilamentName(fPreset || '');
      meta.layerHeight = d.layer_height ? String(d.layer_height) : '';
      const nd = Array.isArray(d.nozzle_diameter) ? d.nozzle_diameter[0] : d.nozzle_diameter;
      meta.nozzleDiameter = nd ? String(nd) : '';
      break;
    }
  }

  // Plate JSON & statistics
  let metaFiles = [];
  try {
    metaFiles = fs.readdirSync(metaDir);
  } catch {
    metaFiles = [];
  }

  const gcodeFiles = metaFiles.filter((f) => /^plate_\d+\.gcode$/.test(f));
  meta.hasSlicedGcode = gcodeFiles.length > 0;

  if (!meta.projectName) {
    const plateJsonFile = metaFiles.find((f) => /^plate_\d+\.json$/.test(f));
    if (plateJsonFile) {
      const pj = readJsonSafe(path.join(metaDir, plateJsonFile));
      const firstObj = pj && Array.isArray(pj.bbox_objects) ? pj.bbox_objects[0] : null;
      if (firstObj && firstObj.name) {
        meta.projectName = cleanProjectName(firstObj.name);
      }
    }
  }

  const statsFiles = metaFiles.filter((f) => /^plate_\d+\.statistics\.json$/.test(f)).sort();
  if (statsFiles.length > 0) {
    const stats = readJsonSafe(path.join(metaDir, statsFiles[0]));
    const summary = stats && stats.summary;
    if (summary) {
      if (Number.isFinite(summary.time)) meta.estTimeSec = summary.time;
      if (Number.isFinite(summary.layer_count)) meta.estLayers = summary.layer_count;
      if (Number.isFinite(summary.weight)) meta.estWeightG = summary.weight;
      if (Number.isFinite(summary.filament_cost)) meta.estCost = summary.filament_cost;
    }
    if (stats && typeof stats.generator === 'string') {
      const vm = stats.generator.match(/OrcaSlicer\s+([\d.]+)/i);
      if (vm) meta.generatorVersion = vm[1];
    }
  }

  return meta;
}

// --- Log Tailer ---

function parseOrcaLogTimestamp(line) {
  // Example: [info]\t2026-12-24 18:10:47.040299[Thread ...]:...
  const m = line.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{1,6})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac] = m;
  const ms = Number(frac.slice(0, 3).padEnd(3, '0'));
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms).getTime();
}

class OrcaLogTailer {
  constructor(logDir, tailBytes = 262144) {
    this.logDir = logDir;
    this.tailBytes = tailBytes;
    this.currentFile = null;
    this.offset = 0;
    this.partialLine = '';
    this.state = {
      projectFile: null, // null = unknown from log, '' = explicitly reset/empty
      slicing: false,
      slicingStartMs: null,
      sliceValid: null,
      lastLogTs: null,
      printer: null,
      printerTs: null,
    };
  }

  reset() {
    this.currentFile = null;
    this.offset = 0;
    this.partialLine = '';
    this.state = {
      projectFile: null,
      slicing: false,
      slicingStartMs: null,
      sliceValid: null,
      lastLogTs: null,
      printer: null,
      printerTs: null,
    };
  }

  findLogFile(pid) {
    let files;
    try {
      files = fs.readdirSync(this.logDir);
    } catch {
      return null;
    }

    const candidates = [];
    for (const f of files) {
      if (!f.startsWith('debug_') || f.startsWith('debug_network_')) continue;
      if (!/\.log\.\d+$/.test(f) && !f.endsWith('.log')) continue;
      const full = path.join(this.logDir, f);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      const matchesPid = pid ? f.includes(`_${pid}.log`) : false;
      candidates.push({ full, mtimeMs: stat.mtimeMs, matchesPid });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.matchesPid !== b.matchesPid) return a.matchesPid ? -1 : 1;
      return b.mtimeMs - a.mtimeMs;
    });
    return candidates[0].full;
  }

  poll(pid) {
    const file = this.findLogFile(pid);
    if (!file) return this.state;

    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return this.state;
    }

    const switchedFile = file !== this.currentFile;
    if (switchedFile || stat.size < this.offset) {
      this.currentFile = file;
      this.partialLine = '';
      this.offset = Math.max(0, stat.size - this.tailBytes);
      // If we started in the middle of a file, drop the first partial line after reading.
      this.dropLeadingLine = this.offset > 0;
    }

    if (stat.size <= this.offset) {
      return this.state;
    }

    const toRead = Math.min(stat.size - this.offset, 2 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(toRead);
    let fd;
    let bytesRead = 0;
    try {
      fd = fs.openSync(file, 'r');
      bytesRead = fs.readSync(fd, buf, 0, toRead, this.offset);
    } catch {
      return this.state;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }

    if (bytesRead <= 0) return this.state;
    this.offset += bytesRead;

    let chunk = this.partialLine + buf.subarray(0, bytesRead).toString('utf8');
    if (this.dropLeadingLine) {
      const nl = chunk.indexOf('\n');
      if (nl === -1) {
        this.partialLine = '';
        return this.state;
      }
      chunk = chunk.slice(nl + 1);
      this.dropLeadingLine = false;
    }

    const lines = chunk.split('\n');
    this.partialLine = lines.pop() || '';

    for (const line of lines) {
      this.processLine(line);
    }

    return this.state;
  }

  processLine(line) {
    if (!line || line.length < 20) return;

    const hasInteresting =
      line.includes('parse_json: payload = ') ||
      line.includes('set_project_filename:') ||
      line.includes('Starting the slicing process') ||
      line.includes('will start slicing') ||
      line.includes('Exporting G-code finished') ||
      line.includes('after print::process') ||
      line.includes('update_slice_result_valid_state:') ||
      line.includes('slicing failed') ||
      line.includes('slicing canceled');
    if (!hasInteresting) return;

    const ts = parseOrcaLogTimestamp(line);
    if (ts) this.state.lastLogTs = ts;

    if (line.includes('set_project_filename:')) {
      const idx = line.indexOf('set_project_filename:');
      const val = line.slice(idx + 'set_project_filename:'.length).trim();
      if (val === 'empty') {
        this.state.projectFile = '';
        this.state.sliceValid = false;
        this.state.slicing = false;
      } else {
        this.state.projectFile = val;
      }
      return;
    }

    if (line.includes('Starting the slicing process') || line.includes('will start slicing')) {
      this.state.slicing = true;
      this.state.slicingStartMs = ts || Date.now();
      return;
    }

    if (
      line.includes('Exporting G-code finished') ||
      line.includes('after print::process') ||
      line.includes('slicing failed') ||
      line.includes('slicing canceled')
    ) {
      this.state.slicing = false;
      return;
    }

    if (line.includes('update_slice_result_valid_state:')) {
      const m = line.match(/update slice result from \d+ to (\d+)/);
      if (m) this.state.sliceValid = m[1] === '1';
      return;
    }

    const pIdx = line.indexOf('parse_json: payload = ');
    if (pIdx !== -1) {
      const jsonStr = line.slice(pIdx + 'parse_json: payload = '.length).trim();
      let payload;
      try {
        payload = JSON.parse(jsonStr);
      } catch {
        return;
      }
      this.mergePrinterPayload(payload, ts || Date.now());
    }
  }

  mergePrinterPayload(payload, ts) {
    if (!payload || typeof payload !== 'object') return;
    const print = payload.print || {};
    const prev = this.state.printer || {};
    const next = { ...prev };

    if (typeof payload.printer_type === 'string' && payload.printer_type) {
      next.printerType = payload.printer_type;
      next.printerName = PRINTER_TYPE_NAMES[payload.printer_type] || payload.printer_type;
    }
    if (typeof print.gcode_state === 'string' && print.gcode_state) {
      next.gcodeState = print.gcode_state.toUpperCase();
    }
    if (typeof print.subtask_name === 'string' && print.subtask_name) {
      next.subtaskName = print.subtask_name;
    }
    if (typeof print.gcode_file === 'string' && print.gcode_file) {
      next.gcodeFile = print.gcode_file;
    }
    if (Number.isFinite(print.mc_percent)) {
      next.percent = print.mc_percent;
    } else if (Number.isFinite(print.percent)) {
      next.percent = print.percent;
    }
    if (Number.isFinite(print.layer_num)) {
      next.layer = print.layer_num;
    }
    if (Number.isFinite(print.total_layer_num)) {
      next.totalLayers = print.total_layer_num;
    }
    if (Number.isFinite(print.mc_remaining_time)) {
      next.remainingMinutes = print.mc_remaining_time;
    } else if (Number.isFinite(print.remain_time)) {
      next.remainingMinutes = print.remain_time;
    }
    if (Number.isFinite(print.nozzle_temper)) {
      next.nozzleTemp = Math.round(print.nozzle_temper);
    }
    if (Number.isFinite(print.nozzle_target_temper)) {
      next.nozzleTargetTemp = Math.round(print.nozzle_target_temper);
    }
    if (Number.isFinite(print.bed_temper)) {
      next.bedTemp = Math.round(print.bed_temper);
    }
    if (Number.isFinite(print.bed_target_temper)) {
      next.bedTargetTemp = Math.round(print.bed_target_temper);
    }
    if (Number.isFinite(print.spd_mag)) {
      next.speedPercent = print.spd_mag;
    }
    if (Array.isArray(print.vir_slot) && print.vir_slot[0] && print.vir_slot[0].tray_type) {
      next.filament = print.vir_slot[0].tray_type;
    }

    this.state.printer = next;
    this.state.printerTs = ts;
  }
}

// --- Activity Builder ---

function truncateDiscord(str, max = 128) {
  if (!str) return undefined;
  const cleaned = String(str).replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (cleaned.length < 2) return undefined;
  if (cleaned.length <= max) return cleaned;
  return cleaned.slice(0, max - 1).trimEnd() + '…';
}

function renderTemplate(template, vars) {
  if (!template || typeof template !== 'string') return '';
  let out = template
    .replace(/\{percent\}%/g, () => (vars.percent !== undefined && vars.percent !== null && vars.percent !== '' ? `${vars.percent}%` : ''))
    .replace(/\{layerHeight\}mm\b/g, () => (vars.layerHeight !== undefined && vars.layerHeight !== null && vars.layerHeight !== '' ? `${vars.layerHeight}mm` : ''))
    .replace(/\{estWeight\}g\b/g, () => (vars.estWeight !== undefined && vars.estWeight !== null && vars.estWeight !== '' ? `${vars.estWeight}g` : ''))
    .replace(/Est\.\s*\{estTime\}/g, () => (vars.estTime !== undefined && vars.estTime !== null && vars.estTime !== '' ? `Est. ${vars.estTime}` : ''))
    .replace(/Layer\s+\{layer\}\/\{totalLayers\}/g, () =>
      vars.layer !== undefined && vars.layer !== null && vars.layer !== '' && vars.totalLayers !== undefined && vars.totalLayers !== null && vars.totalLayers !== ''
        ? `Layer ${vars.layer}/${vars.totalLayers}`
        : ''
    )
    .replace(/\{nozzleTemp\}°C\/\{bedTemp\}°C/g, () =>
      vars.nozzleTemp !== undefined && vars.nozzleTemp !== null && vars.nozzleTemp !== '' && vars.bedTemp !== undefined && vars.bedTemp !== null && vars.bedTemp !== ''
        ? `${vars.nozzleTemp}°C/${vars.bedTemp}°C`
        : ''
    )
    .replace(/\{(\w+)\}/g, (_, key) => {
      const val = vars[key];
      return val === undefined || val === null ? '' : String(val);
    });

  // Clean up dangling separators when optional values are empty
  out = out
    .split('·')
    .map((part) => part.replace(/\s{2,}/g, ' ').trim())
    .filter(Boolean)
    .join(' · ');
  return out;
}

function collectSnapshot(cfg, tailer) {
  const proc = detectOrcaSlicerProcess();
  const conf = readOrcaConf(cfg.orcaslicer.configDir);

  if (!proc) {
    return {
      running: false,
      proc: null,
      conf,
      backup: null,
      log: null,
      mode: 'appClosed',
    };
  }

  const backupDir = findActiveBackupDir(proc.pid, cfg.orcaslicer.backupBaseDir);
  const backup = readBackupMetadata(backupDir);
  const log = tailer.poll(proc.pid);

  const now = Date.now();
  const printerFresh =
    Boolean(log.printer && log.printerTs) &&
    now - log.printerTs <= (cfg.printerStaleSeconds || 90) * 1000;

  const slicingFresh =
    Boolean(log.slicing && log.slicingStartMs) &&
    now - log.slicingStartMs <= (cfg.slicingTimeoutSeconds || 300) * 1000;

  const projectFile =
    log.projectFile !== null && log.projectFile !== ''
      ? log.projectFile
      : backup && backup.projectFile
        ? backup.projectFile
        : '';

  const projectName =
    (projectFile && cleanProjectName(projectFile)) ||
    (backup && backup.projectName) ||
    '';

  const gcodeState = printerFresh && log.printer ? log.printer.gcodeState || '' : '';

  let mode = 'idle';
  if (cfg.preferPrinterWhenPrinting && printerFresh && gcodeState === 'RUNNING') {
    mode = 'printing';
  } else if (cfg.preferPrinterWhenPrinting && printerFresh && gcodeState === 'PAUSE') {
    mode = 'paused';
  } else if (cfg.preferPrinterWhenPrinting && printerFresh && gcodeState === 'PREPARE') {
    mode = 'preparing';
  } else if (slicingFresh) {
    mode = 'slicing';
  } else if (projectName) {
    if (log.sliceValid === true || (backup && (backup.hasSlicedGcode || backup.estTimeSec))) {
      mode = 'sliced';
    } else {
      mode = 'editing';
    }
  }

  return {
    running: true,
    proc,
    conf,
    backup,
    log,
    printerFresh,
    slicingFresh,
    projectFile,
    projectName,
    mode,
  };
}

function buildVars(snapshot, cfg) {
  const { conf, backup, log, projectName, printerFresh } = snapshot;
  const p = printerFresh && log && log.printer ? log.printer : {};
  const hideProject = Boolean(cfg.privacy && cfg.privacy.hideProjectName);
  const hidePrinter = Boolean(cfg.privacy && cfg.privacy.hidePrinterTelemetry);

  const version = conf.version || (backup && backup.generatorVersion) || '';
  const printer =
    (!hidePrinter && p.printerName) ||
    (backup && (backup.printerModel || backup.printerPreset)) ||
    conf.printer ||
    'OrcaSlicer';
  const filament =
    (!hidePrinter && p.filament) ||
    (backup && backup.filamentType) ||
    conf.filament ||
    '';

  const safeProject = hideProject ? 'a 3D project' : projectName || 'Untitled';
  const jobRaw = p.subtaskName || cleanProjectName(p.gcodeFile || '') || projectName || 'Print job';
  const safeJob = hideProject ? '3D print' : jobRaw;

  const estTime = backup && backup.estTimeSec ? formatDurationSeconds(backup.estTimeSec) : '';
  const estWeight =
    backup && Number.isFinite(backup.estWeightG) ? backup.estWeightG.toFixed(1) : '';
  const estLayers =
    backup && Number.isFinite(backup.estLayers) ? String(backup.estLayers) : '';

  const remaining =
    !hidePrinter && Number.isFinite(p.remainingMinutes) && p.remainingMinutes > 0
      ? `${formatDurationMinutes(p.remainingMinutes)} left`
      : '';

  return {
    version,
    printer,
    filament,
    project: safeProject,
    job: safeJob,
    layerHeight: backup && backup.layerHeight ? backup.layerHeight : '',
    nozzle: backup && backup.nozzleDiameter ? backup.nozzleDiameter : '',
    estTime,
    estWeight,
    estLayers,
    percent: !hidePrinter && Number.isFinite(p.percent) ? String(p.percent) : '',
    layer: !hidePrinter && Number.isFinite(p.layer) ? String(p.layer) : '',
    totalLayers: !hidePrinter && Number.isFinite(p.totalLayers) ? String(p.totalLayers) : '',
    remaining,
    nozzleTemp: !hidePrinter && Number.isFinite(p.nozzleTemp) ? String(p.nozzleTemp) : '',
    bedTemp: !hidePrinter && Number.isFinite(p.bedTemp) ? String(p.bedTemp) : '',
    speedPercent: !hidePrinter && Number.isFinite(p.speedPercent) ? String(p.speedPercent) : '',
  };
}

function buildActivity(snapshot, cfg, daemonStartMs, lastEndSecRef) {
  if (!snapshot.running && !cfg.showWhenIdle) {
    return null;
  }

  const vars = buildVars(snapshot, cfg);
  const tpl = (cfg.templates && cfg.templates[snapshot.mode]) || DEFAULT_CONFIG.templates.idle;

  const details = truncateDiscord(renderTemplate(tpl.details, vars));
  let stateText = renderTemplate(tpl.state, vars);
  if (!stateText && (snapshot.mode === 'printing' || snapshot.mode === 'paused' || snapshot.mode === 'preparing')) {
    stateText = vars.printer;
  }
  const state = truncateDiscord(stateText);

  const activity = {
    type: Number.isInteger(cfg.activityType) ? cfg.activityType : 0,
  };
  if (details) activity.details = details;
  if (state) activity.state = state;

  // Assets
  const assets = {};
  if (cfg.discord.largeImageKey) {
    assets.large_image = cfg.discord.largeImageKey;
    const largeText = truncateDiscord(renderTemplate(cfg.discord.largeImageText, vars));
    if (largeText) assets.large_text = largeText;
  }
  if (cfg.discord.smallImageKey) {
    assets.small_image = cfg.discord.smallImageKey;
  }
  const smallTextTpl = tpl.smallImageText || cfg.discord.smallImageText || '';
  if (assets.small_image && smallTextTpl) {
    const smallText = truncateDiscord(renderTemplate(smallTextTpl, vars));
    if (smallText) assets.small_text = smallText;
  }
  if (Object.keys(assets).length > 0) {
    activity.assets = assets;
  }

  // Timestamps (Discord IPC expects Unix milliseconds)
  if (
    snapshot.mode === 'printing' &&
    cfg.useCountdownWhenPrinting &&
    !(cfg.privacy && cfg.privacy.hidePrinterTelemetry) &&
    snapshot.log &&
    snapshot.log.printer &&
    Number.isFinite(snapshot.log.printer.remainingMinutes) &&
    snapshot.log.printer.remainingMinutes > 0
  ) {
    const targetEndSec = Math.floor(Date.now() / 1000 + snapshot.log.printer.remainingMinutes * 60);
    // Avoid jittering timestamps.end by a few seconds every poll
    if (!lastEndSecRef.value || Math.abs(targetEndSec - lastEndSecRef.value) > 75) {
      lastEndSecRef.value = targetEndSec;
    }
    activity.timestamps = { end: lastEndSecRef.value * 1000 };
  } else {
    lastEndSecRef.value = null;
    if (snapshot.mode === 'slicing' && snapshot.log && snapshot.log.slicingStartMs) {
      activity.timestamps = { start: Math.floor(snapshot.log.slicingStartMs) };
    } else if (cfg.timestampMode === 'process-start' && snapshot.proc && snapshot.proc.startTimeMs) {
      activity.timestamps = { start: Math.floor(snapshot.proc.startTimeMs) };
    } else if (cfg.timestampMode === 'daemon-start') {
      activity.timestamps = { start: Math.floor(daemonStartMs) };
    }
  }

  // Buttons (Discord allows max 2)
  if (Array.isArray(cfg.discord.buttons) && cfg.discord.buttons.length > 0) {
    const buttons = cfg.discord.buttons
      .filter((b) => b && typeof b.label === 'string' && typeof b.url === 'string' && /^https?:\/\//.test(b.url))
      .slice(0, 2)
      .map((b) => ({ label: truncateDiscord(b.label, 32), url: b.url }))
      .filter((b) => b.label);
    if (buttons.length > 0) activity.buttons = buttons;
  }

  return activity;
}

// --- Discord IPC Client ---

function getDiscordIpcCandidates() {
  const dirs = [];
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime) {
    dirs.push(runtime);
    dirs.push(path.join(runtime, 'app', 'com.discordapp.Discord'));
    dirs.push(path.join(runtime, 'snap.discord'));
  }
  const tmpDirs = [process.env.TMPDIR, process.env.TMP, process.env.TEMP, '/tmp'].filter(Boolean);
  for (const d of tmpDirs) {
    dirs.push(d);
    dirs.push(path.join(d, 'app', 'com.discordapp.Discord'));
    dirs.push(path.join(d, 'snap.discord'));
  }

  const seen = new Set();
  const sockets = [];
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (let i = 0; i < 10; i++) {
      const p = path.join(dir, `discord-ipc-${i}`);
      try {
        const st = fs.statSync(p);
        if (st.isSocket()) sockets.push(p);
      } catch {
        // not present
      }
    }
  }
  return sockets;
}

function encodeIpcFrame(op, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(8 + body.length);
  frame.writeInt32LE(op, 0);
  frame.writeInt32LE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

class DiscordIpcClient {
  constructor(onLog) {
    this.onLog = onLog || (() => {});
    this.socket = null;
    this.socketPath = null;
    this.appId = '';
    this.ready = false;
    this.connecting = false;
    this.recvBuf = Buffer.alloc(0);
    this.lastActivityJson = null;
    this.warnedMissingAsset = false;
    this.lastSentLargeImage = null;
    this.onReady = null;
    this.onClose = null;
  }

  isConnected() {
    return this.ready && this.socket && !this.socket.destroyed;
  }

  connect(appId) {
    if (this.connecting || (this.socket && !this.socket.destroyed && this.appId === appId)) {
      return;
    }
    this.disconnect();
    if (!appId) return;

    const candidates = getDiscordIpcCandidates();
    if (candidates.length === 0) return;

    this.appId = appId;
    this.connecting = true;
    this.socketPath = candidates[0];
    this.recvBuf = Buffer.alloc(0);

    const sock = net.createConnection(this.socketPath);
    this.socket = sock;

    sock.on('connect', () => {
      this.connecting = false;
      this.onLog(`Connected to Discord IPC at ${this.socketPath}`);
      this.sendRaw(IPC_OP.HANDSHAKE, { v: 1, client_id: this.appId });
    });

    sock.on('data', (chunk) => {
      this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
      this.drainFrames();
    });

    sock.on('error', (err) => {
      this.connecting = false;
      if (err && err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') {
        this.onLog(`Discord IPC error: ${err.message}`);
      }
    });

    sock.on('close', () => {
      const wasReady = this.ready;
      this.connecting = false;
      this.ready = false;
      this.socket = null;
      this.lastActivityJson = null;
      if (wasReady) this.onLog('Disconnected from Discord IPC');
      if (this.onClose) this.onClose();
    });
  }

  drainFrames() {
    while (this.recvBuf.length >= 8) {
      const op = this.recvBuf.readInt32LE(0);
      const len = this.recvBuf.readInt32LE(4);
      if (len < 0 || len > 16 * 1024 * 1024) {
        this.disconnect();
        return;
      }
      if (this.recvBuf.length < 8 + len) return;
      const body = this.recvBuf.subarray(8, 8 + len).toString('utf8');
      this.recvBuf = this.recvBuf.subarray(8 + len);

      let msg = null;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }

      if (op === IPC_OP.PING) {
        this.sendRaw(IPC_OP.PONG, msg);
      } else if (op === IPC_OP.CLOSE) {
        this.onLog(`Discord closed IPC: ${msg && msg.message ? msg.message : body}`);
        this.disconnect();
      } else if (op === IPC_OP.FRAME) {
        if (msg && msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
          this.ready = true;
          const user = msg.data && msg.data.user ? msg.data.user.username : 'unknown';
          this.onLog(`Discord RPC ready (user: ${user})`);
          if (this.onReady) this.onReady();
        } else if (msg && msg.cmd === 'SET_ACTIVITY') {
          if (msg.evt === 'ERROR') {
            this.onLog(`SET_ACTIVITY rejected: ${msg.data ? msg.data.message || JSON.stringify(msg.data) : body}`);
          } else if (msg.data) {
            const label = [msg.data.details, msg.data.state].filter(Boolean).join(' | ');
            this.onLog(`Presence updated: ${msg.data.name || 'OrcaSlicer'}${label ? ' — ' + label : ''}`);
            if (
              this.lastSentLargeImage &&
              !(msg.data.assets && msg.data.assets.large_image) &&
              !this.warnedMissingAsset
            ) {
              this.warnedMissingAsset = true;
              this.onLog(`Warning: Discord ignored large_image "${this.lastSentLargeImage}" (upload it in Developer Portal → Rich Presence → Art Assets)`);
            }
          }
        } else if (msg && msg.evt === 'ERROR') {
          this.onLog(`Discord RPC error: ${msg.data ? msg.data.message || JSON.stringify(msg.data) : body}`);
        }
      }
    }
  }

  sendRaw(op, obj) {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeIpcFrame(op, obj));
      return true;
    } catch {
      return false;
    }
  }

  setActivity(activity, pid, force = false) {
    if (!this.isConnected()) return false;
    const json = JSON.stringify(activity);
    if (!force && json === this.lastActivityJson) return true;
    this.lastSentLargeImage =
      activity && activity.assets && activity.assets.large_image ? activity.assets.large_image : null;
    const ok = this.sendRaw(IPC_OP.FRAME, {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: pid || process.pid,
        activity: activity || null,
      },
      nonce: crypto.randomUUID(),
    });
    if (ok) this.lastActivityJson = json;
    return ok;
  }

  clearActivity(pid) {
    return this.setActivity(null, pid, false);
  }

  disconnect() {
    this.connecting = false;
    this.ready = false;
    this.lastActivityJson = null;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

// --- CLI / Main ---

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${ts}] ${msg}`);
}

function runStatus(cfgLoader) {
  const cfg = cfgLoader.config;
  const tailer = new OrcaLogTailer(cfg.orcaslicer.logDir, cfg.logTailBytes);
  const snapshot = collectSnapshot(cfg, tailer);
  const lastEndSecRef = { value: null };
  const activity = buildActivity(snapshot, cfg, Date.now(), lastEndSecRef);
  const ipcSockets = getDiscordIpcCandidates();

  console.log('=== orcaslicer-rpc status ===');
  console.log(`Config file:   ${cfgLoader.configPath}${cfgLoader.loadedFromFile ? '' : ' (not found, using defaults)'}`);
  console.log(`Discord appId: ${cfg.discord.appId ? cfg.discord.appId : '(not set — create an app at https://discord.com/developers/applications)'}`);
  console.log(`Discord IPC:   ${ipcSockets.length > 0 ? ipcSockets.join(', ') : '(not found — is Discord desktop running?)'}`);
  console.log('');
  if (!snapshot.running) {
    console.log('OrcaSlicer:    not running');
  } else {
    console.log(`OrcaSlicer:    running (pid ${snapshot.proc.pid}, exe ${snapshot.proc.exePath})`);
    console.log(`Version:       ${snapshot.conf.version || (snapshot.backup && snapshot.backup.generatorVersion) || 'unknown'}`);
    console.log(`Mode:          ${snapshot.mode}`);
    console.log(`Project file:  ${snapshot.projectFile || '(none)'}`);
    console.log(`Project name:  ${snapshot.projectName || '(none)'}`);
    if (snapshot.backup) {
      console.log(`Backup dir:    ${snapshot.backup.backupDir}`);
      console.log(`Printer:       ${snapshot.backup.printerModel || snapshot.backup.printerPreset || snapshot.conf.printer || 'unknown'}`);
      console.log(`Filament:      ${snapshot.backup.filamentType || snapshot.conf.filament || 'unknown'} (${snapshot.backup.filamentPreset || 'default'})`);
      console.log(`Layer height:  ${snapshot.backup.layerHeight || '?'}mm`);
      if (snapshot.backup.estTimeSec) {
        console.log(`Slice est.:    ${formatDurationSeconds(snapshot.backup.estTimeSec)}, ${snapshot.backup.estLayers || '?'} layers, ${snapshot.backup.estWeightG ? snapshot.backup.estWeightG.toFixed(1) : '?'}g`);
      }
    }
    if (snapshot.log && snapshot.log.printer) {
      const p = snapshot.log.printer;
      const ageSec = snapshot.log.printerTs ? Math.round((Date.now() - snapshot.log.printerTs) / 1000) : '?';
      console.log(`Printer live:  ${p.gcodeState || '?'} (${ageSec}s ago)${snapshot.printerFresh ? '' : ' [STALE]'}`);
      if (p.subtaskName) console.log(`  Job:         ${p.subtaskName}`);
      if (Number.isFinite(p.percent)) console.log(`  Progress:    ${p.percent}% · Layer ${p.layer ?? '?'}/${p.totalLayers ?? '?'} · ${formatDurationMinutes(p.remainingMinutes)} left`);
      if (Number.isFinite(p.nozzleTemp) || Number.isFinite(p.bedTemp)) {
        console.log(`  Temps:       Nozzle ${p.nozzleTemp ?? '?'}°C / Bed ${p.bedTemp ?? '?'}°C`);
      }
    } else {
      console.log('Printer live:  (no MQTT telemetry found in recent log tail)');
    }
  }
  console.log('');
  console.log('Rendered Discord activity:');
  console.log(JSON.stringify(activity, null, 2));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const cfgLoader = new ConfigLoader(args.configPath);

  if (args.status) {
    runStatus(cfgLoader);
    return;
  }

  const daemonStartMs = Date.now();
  const tailer = new OrcaLogTailer(cfgLoader.config.orcaslicer.logDir, cfgLoader.config.logTailBytes);
  const ipc = new DiscordIpcClient(log);
  const lastEndSecRef = { value: null };

  let lastPid = null;
  let lastDryJson = null;
  let warnedNoAppId = false;
  let shuttingDown = false;
  let timer = null;

  function tick(forceSend = false) {
    if (shuttingDown) return;
    if (cfgLoader.reload()) {
      log(`Reloaded config from ${cfgLoader.configPath}`);
      tailer.logDir = cfgLoader.config.orcaslicer.logDir;
      tailer.tailBytes = cfgLoader.config.logTailBytes;
      forceSend = true;
    }

    const cfg = cfgLoader.config;
    const snapshot = collectSnapshot(cfg, tailer);

    if (snapshot.running && snapshot.proc.pid !== lastPid) {
      if (lastPid !== null) tailer.reset();
      lastPid = snapshot.proc.pid;
      log(`Detected OrcaSlicer (pid ${snapshot.proc.pid})`);
    } else if (!snapshot.running && lastPid !== null) {
      log('OrcaSlicer exited');
      lastPid = null;
      tailer.reset();
    }

    const activity = buildActivity(snapshot, cfg, daemonStartMs, lastEndSecRef);

    if (args.dryRun) {
      const j = JSON.stringify({ mode: snapshot.mode, activity });
      if (j !== lastDryJson) {
        lastDryJson = j;
        log(`[dry-run] mode=${snapshot.mode} activity=${JSON.stringify(activity)}`);
      }
      return;
    }

    if (!cfg.discord.appId) {
      if (!warnedNoAppId) {
        warnedNoAppId = true;
        log(`discord.appId is not configured. Set it in ${cfgLoader.configPath} (or ORCASLICER_RPC_APP_ID env var).`);
      }
      if (args.once) {
        process.exitCode = 1;
        shutdown();
      }
      return;
    }
    warnedNoAppId = false;

    if (!ipc.isConnected()) {
      ipc.connect(cfg.discord.appId);
      return;
    }

    const targetPid = snapshot.proc ? snapshot.proc.pid : process.pid;
    if (activity) {
      ipc.setActivity(activity, targetPid, forceSend);
    } else {
      ipc.clearActivity(targetPid);
    }

    if (args.once && ipc.isConnected()) {
      setTimeout(() => shutdown(), 500);
    }
  }

  ipc.onReady = () => {
    tick(true);
  };

  function scheduleNext() {
    if (shuttingDown) return;
    const interval = Math.max(1000, Number(cfgLoader.config.pollIntervalMs) || 5000);
    timer = setTimeout(() => {
      tick(false);
      scheduleNext();
    }, interval);
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) clearTimeout(timer);
    if (ipc.isConnected()) {
      ipc.clearActivity(lastPid || process.pid);
      setTimeout(() => {
        ipc.disconnect();
        process.exit(process.exitCode || 0);
      }, 200);
    } else {
      ipc.disconnect();
      process.exit(process.exitCode || 0);
    }
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log(`Starting orcaslicer-rpc (config: ${cfgLoader.configPath})`);
  tick(true);
  if (!args.once) {
    scheduleNext();
  } else {
    // Safety timeout for --once if Discord isn't running
    setTimeout(() => {
      if (!shuttingDown) {
        log('Timed out waiting for Discord IPC');
        process.exitCode = 1;
        shutdown();
      }
    }, 5000);
  }
}

if (require.main === module) {
  main();
}
