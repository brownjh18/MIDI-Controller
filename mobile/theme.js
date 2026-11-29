/* Shared palette, mixer constants and formatting helpers.
 * Mirrors the iOS Palette / MixerDefaults so both controllers agree.
 */

export const DARK = {
  bg: '#0d0d0d',
  chassis: '#191919',
  chassisEdge: '#2b2b2b',
  panel: '#1f1f1f',
  panelEdge: '#2e2e2e',
  inset: '#141414',
  surface: '#2b2b2b',
  surfaceEdge: '#3a3a3a',
  popover: '#0a0a0a',
  display: '#0a0f24',
  textWhite: '#f2f2f2',
  textGray: '#9a9a9a',
  textDim: '#5f5f5f',
  onAccent: '#0d0d0d',
  blue: '#1e9bff',
  cyan: '#00e0ff',
  green: '#31e06a',
  amber: '#ffc832',
  red: '#ff4d4d',
  knobBody: '#3b3b3b',
  knobHub: '#2a2a2a',
  faderCap: '#4a4a4a',
  faderCapEdge: '#ffffff',
  dim: 'rgba(0,0,0,0.72)',
  shadow: 'rgba(0,0,0,0.7)',
};

export const LIGHT = {
  bg: '#eef1f5',
  chassis: '#ffffff',
  chassisEdge: '#d5dae2',
  panel: '#ffffff',
  panelEdge: '#dde2e9',
  inset: '#e9edf2',
  surface: '#e4e9ef',
  surfaceEdge: '#c9d0da',
  popover: '#ffffff',
  display: '#e8eef9',
  textWhite: '#101418',
  textGray: '#565d68',
  textDim: '#767e8a',
  onAccent: '#ffffff',
  blue: '#0a6fe0',
  cyan: '#0090ad',
  green: '#14a44d',
  amber: '#b8790a',
  red: '#d92d20',
  knobBody: '#eef1f5',
  knobHub: '#f8fafc',
  faderCap: '#f6f8fa',
  faderCapEdge: '#b6c0cc',
  dim: 'rgba(0,0,0,0.30)',
  shadow: 'rgba(0,0,0,0.12)',
};

const TRACK_COLORS = [
  '#2f9bff',
  '#00e0ff',
  '#31e06a',
  '#ffd23f',
  '#ff9f1c',
  '#ff4d8d',
  '#b06bff',
  '#ff5c5c',
];

export const MAX_TRACKS = 15;

export const MIXER_CHANNELS = Array.from({ length: MAX_TRACKS }, (_, index) => ({
  name: `CH ${index + 1}`,
  color: TRACK_COLORS[index % TRACK_COLORS.length],
}));

export const FADER_SLOTS = [
  { label: 'REVERB', index: 0, cc: 91, color: '#00e0ff' },
  { label: 'DELAY', index: 1, cc: 94, color: '#b06bff' },
  { label: 'MASTER', index: 5, cc: 7, color: '#31e06a' },
];
export const MAIN_FX_CHANNEL = 8;
export const INITIAL_FADER_VALUES = [47, 90, 0, 0, 0, 100];
export const INITIAL_MIXER_VOLUMES = Array.from(
  { length: MAX_TRACKS },
  (_, i) => (i === 0 ? 100 : Math.max(30, 100 - i * 8))
);
export const INITIAL_MIXER_PANS = Array.from({ length: MAX_TRACKS }, () => 64);

export const DAW_COLORS = [
  '#2f9bff',
  '#00e0ff',
  '#b06bff',
  '#31e06a',
  '#ff9f1c',
  '#ff4d8d',
  '#ffd23f',
  '#ff5c5c',
  '#4dd3ff',
];

const DAW_KEYS = {
  ableton: 0,
  flstudio: 1,
  reaper: 2,
  studioone: 3,
  logic: 4,
  cakewalk: 5,
  cubase: 6,
  protools: 7,
  bitwig: 8,
};

export function dawKey(id) {
  return DAW_KEYS[String(id || '').toLowerCase()] ?? 0;
}

export function dawColor(id) {
  return DAW_COLORS[dawKey(id)] || DAW_COLORS[0];
}

export function dawBadge(id) {
  switch (String(id || '').toLowerCase()) {
    case 'ableton':
      return 'ABLETON';
    case 'studioone':
      return 'STUDIO ONE';
    case 'flstudio':
      return 'FL STUDIO';
    case 'reaper':
      return 'REAPER';
    case 'logic':
      return 'LOGIC';
    case 'cakewalk':
      return 'CAKEWALK';
    case 'cubase':
      return 'CUBASE';
    case 'protools':
      return 'PRO TOOLS';
    case 'bitwig':
      return 'BITWIG';
    default:
      return String(id || '').toUpperCase() || 'DAW';
  }
}

export function isGenericTrackName(name) {
  const value = String(name || '').trim();
  if (!value) return true;
  return /^track\s*\d+$/i.test(value) || /^ch\s*\d+$/i.test(value);
}

export function volumeToDb(byte) {
  const v = Math.max(0, Math.min(127, Math.round(Number(byte) || 0))) / 127;
  if (v <= 0) return '-inf';
  const db = (6.0 * Math.log(v / 0.8)) / Math.log(1.0 / 0.8);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function stripPanLabel(pan) {
  const offset = Number(pan || 64) - 64;
  if (offset === 0) return 'C';
  if (offset < 0) return `L${Math.round((-offset / 64) * 100)}`;
  return `R${Math.round((offset / 64) * 100)}`;
}

export function displayPanLabel(pan, waiting) {
  if (waiting) return '—';
  const offset = Number(pan || 64) - 64;
  if (offset === 0) return 'CENTER';
  if (offset < 0) return `L ${Math.round((-offset / 64) * 100)}`;
  return `R ${Math.round((offset / 64) * 100)}`;
}

export function midiChannelForTrack(index) {
  return index < MAIN_FX_CHANNEL ? index : index + 1;
}

export function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

