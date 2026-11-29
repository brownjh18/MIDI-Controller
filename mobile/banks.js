/* Per-DAW bank storage: 40 recallable snapshots of the whole rig.
 *
 * Layout matches the iOS BankStore: each workstation keeps its own
 * AsyncStorage key, so Ableton's presets and Studio One's never collide.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

export const MAX_BANKS = 40;
export const PER_PAGE = 8;
export const PAGE_COUNT = MAX_BANKS / PER_PAGE;

export function sanitizeDawId(daw) {
  const cleaned = String(daw || '')
    .toLowerCase()
    .split(/[-_. ]+/)
    .filter(Boolean)
    .join('-');
  return cleaned || 'ableton';
}

export function emptyBanks() {
  return Array.from({ length: MAX_BANKS }, (_, id) => ({
    id,
    name: null,
    snapshot: null,
    baseline: null,
    savedAt: null,
  }));
}

export function bankKey(daw) {
  return `@midi_controller:banks:${sanitizeDawId(daw)}`;
}

export async function loadBankState(daw) {
  try {
    const raw = await AsyncStorage.getItem(bankKey(daw));
    if (!raw) return { banks: emptyBanks(), active: null };
    const parsed = JSON.parse(raw);
    const restored = emptyBanks();
    const source = Array.isArray(parsed?.banks) ? parsed.banks : [];
    for (const bank of source) {
      if (!bank || !Number.isInteger(bank.id)) continue;
      if (bank.id < 0 || bank.id >= MAX_BANKS) continue;
      restored[bank.id] = {
        id: bank.id,
        name: typeof bank.name === 'string' ? bank.name : null,
        snapshot: bank.snapshot || null,
        baseline: bank.baseline || null,
        savedAt: bank.savedAt || null,
      };
    }
    const active =
      Number.isInteger(parsed?.active) &&
      parsed.active >= 0 &&
      parsed.active < MAX_BANKS
        ? parsed.active
        : null;
    return { banks: restored, active };
  } catch {
    return { banks: emptyBanks(), active: null };
  }
}

export async function saveBankState(daw, banks, active) {
  try {
    await AsyncStorage.setItem(
      bankKey(daw),
      JSON.stringify({ banks, active })
    );
  } catch {
    /* storage is best-effort; a failed write must never break a performance */
  }
}

/* Everything a bank remembers: every strip, the MAIN levels and every
 * mirrored device control (normalised 0..1 positions). */
export function captureBankSnapshot({
  volumes,
  pans,
  fxVolumes,
  deviceChains,
}) {
  const devices = [];
  (deviceChains || []).forEach((chain, track) => {
    (chain || []).forEach((device, deviceIndex) => {
      (device?.params || []).forEach((param, paramIndex) => {
        if (Number.isFinite(param?.value)) {
          devices.push({
            track,
            device: deviceIndex,
            param: paramIndex,
            value: param.value,
          });
        }
      });
    });
  });
  return {
    volumes: (volumes || []).slice(),
    pans: (pans || []).slice(),
    fxVolumes: (fxVolumes || []).slice(),
    devices,
  };
}

export function bankName(bank, slot) {
  if (bank?.name) return bank.name;
  return `BANK ${slot + 1}`;
}
