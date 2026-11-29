import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  TextInput,
  PanResponder,
  Platform,
  Pressable,
  StatusBar,
  ScrollView,
  useWindowDimensions,
  useColorScheme,
  AppState,
  Linking,
  Switch,
  Modal,
} from 'react-native';
import * as Battery from 'expo-battery';
import * as Network from 'expo-network';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  DARK,
  LIGHT,
  MIXER_CHANNELS,
  MAX_TRACKS,
  FADER_SLOTS,
  MAIN_FX_CHANNEL,
  INITIAL_FADER_VALUES,
  INITIAL_MIXER_VOLUMES,
  INITIAL_MIXER_PANS,
  dawBadge,
  dawColor,
  isGenericTrackName,
  volumeToDb,
  stripPanLabel,
  displayPanLabel,
  midiChannelForTrack,
} from './theme';
import {
  captureBankSnapshot,
  emptyBanks,
  loadBankState,
  saveBankState,
} from './banks';
import BankPanel from './BankPanel';
import TrackDetail from './TrackDetail';
import DawPicker from './DawPicker';

const STORAGE_KEY = '@midi_controller:serverIp';
const SERVER_PORT = '8765';
const IS_WEB = Platform.OS === 'web';
/* Zero-config name the bridge announces over mDNS (midi-bridge.local). */
const MDNS_HOST = 'midi-bridge.local';
/* On the web the page's own host is the bridge; native builds have to find
   it on the LAN. */
const PAGE_HOST =
  IS_WEB && typeof window !== 'undefined' && window.location
    ? window.location.hostname || ''
    : '';
const DEFAULT_SERVER_HOST = PAGE_HOST || MDNS_HOST;
/* Always points at the newest published build, so the link in Settings keeps
   working after later releases. */
const RELEASES_URL =
  'https://github.com/brownjh18/MIDI-Controller/releases/latest';
/* Shown in the update row; follows the version in app.json automatically. */
const APP_VERSION = require('./app.json').expo.version;
/* How long a single LAN probe may take before that address is written off. */
const PROBE_TIMEOUT = 700;
/* Reconnect cadence: retry fast enough that plugging in a cable feels
   immediate, but not so fast that a switched-off bridge floods the LAN. */
const RETRY_DELAY = 1000;
const RACE_TIMEOUT = 4000;
const PING_INTERVAL = 2500;
const WATCHDOG_TIMEOUT = 7500;
const HEALTHY_PING_MS = 5000;
/* USB tether ranges. An iPhone hotspot uses 172.20.10.0/28; Android USB
   tethering and Windows Internet Connection Sharing use 192.168.42.x and
   192.168.137.x. The bridge on the laptop sits in one of these, so the app
   probes them directly instead of depending on mDNS over the cable. */
const USB_TETHER_HOSTS = [
  ...Array.from({ length: 13 }, (_, i) => `172.20.10.${i + 2}`),
  ...Array.from({ length: 29 }, (_, i) => `192.168.42.${i + 2}`),
  ...Array.from({ length: 19 }, (_, i) => `192.168.137.${i + 2}`),
];
/* Android emulators reach the host machine at 10.0.2.2 (AOSP/QEMU) or
   10.0.3.2 (Genymotion). Include them so the app connects when the bridge
   runs on the same machine as the emulator. */
const EMULATOR_HOSTS = ['10.0.2.2', '10.0.3.2'];

const DAW_KEY = '@midi_controller:selectedDaw';
const APPEARANCE_KEY = '@midi_controller:appearanceMode';
const FOLLOW_KEY = '@midi_controller:followSelection';
const CONNECTION_KEY = '@midi_controller:connectionType';
const PICKED_DAW_KEY = '@midi_controller:hasPickedDaw';
const RELEASE_API =
  'https://api.github.com/repos/brownjh18/MIDI-Controller/releases/latest';

/* Opens a throwaway WebSocket just long enough to learn whether a bridge
   answers at this address. Resolves with the host (or null). */
function probeHost(host) {
  return new Promise((resolve) => {
    let socket = null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (socket) {
          socket.onopen = null;
          socket.onerror = null;
          socket.onclose = null;
          socket.close();
        }
      } catch {
        /* already gone */
      }
      resolve(ok ? host : null);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT);
    try {
      socket = new WebSocket(`ws://${host}:${SERVER_PORT}`);
    } catch {
      finish(false);
      return;
    }
    socket.onopen = () => finish(true);
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
  });
}

function isIPv4(value) {
  const parts = String(value || '').split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

function subnetBase(address) {
  return String(address).split('.').slice(0, 3).join('.');
}

/* Probes every host on one /24, a batch at a time, and stops as soon as
   something answers. */
async function sweepSubnet(base, skip) {
  const hosts = [];
  for (let host = 1; host <= 254; host += 1) {
    const candidate = `${base}.${host}`;
    if (candidate !== skip) hosts.push(candidate);
  }
  const batchSize = 48;
  for (let start = 0; start < hosts.length; start += batchSize) {
    const answers = await Promise.all(
      hosts.slice(start, start + batchSize).map(probeHost)
    );
    const found = answers.filter(Boolean);
    if (found.length) return found;
  }
  return [];
}

/* Theme context: App supplies the palette and the matching stylesheet, so
 * helper components and overlays render in light or dark mode. */
const ThemeContext = createContext({ C: DARK });
function useTheme() {
  return useContext(ThemeContext);
}


/* ------------------------------------------------------------------ */
/*  Bluetooth glyph                                                   */
/* ------------------------------------------------------------------ */
function BluetoothGlyph({ color, size = 18 }) {
  const { styles } = useTheme();
  const stroke = Math.max(2, size * 0.12);
  const diag = size * 0.5;
  const offset = size * 0.24;
  return (
    <View style={{ width: size, height: size * 1.25 }}>
      <View style={[styles.glyphStem, { backgroundColor: color, width: stroke }]} />
      <View
        style={[
          styles.glyphDiag,
          { backgroundColor: color, width: diag, height: stroke, top: size * 0.2, left: offset, transform: [{ rotate: '55deg' }] },
        ]}
      />
      <View
        style={[
          styles.glyphDiag,
          { backgroundColor: color, width: diag, height: stroke, top: size * 0.2, left: offset - diag + stroke, transform: [{ rotate: '-55deg' }] },
        ]}
      />
      <View
        style={[
          styles.glyphDiag,
          { backgroundColor: color, width: diag, height: stroke, bottom: size * 0.2, left: offset, transform: [{ rotate: '-55deg' }] },
        ]}
      />
      <View
        style={[
          styles.glyphDiag,
          { backgroundColor: color, width: diag, height: stroke, bottom: size * 0.2, left: offset - diag + stroke, transform: [{ rotate: '55deg' }] },
        ]}
      />
    </View>
  );
}

/* ------------------------------------------------------------------ */
/*  PanResponder helper                                               */
/* ------------------------------------------------------------------ */
function usePanResponder({
  onStartShouldSet = () => true,
  onMoveShouldSet = () => false,
  onGrant,
  onMove,
  onRelease,
  onTerminate,
}) {
  const cbRef = useRef({
    onStartShouldSet,
    onMoveShouldSet,
    onGrant,
    onMove,
    onRelease,
    onTerminate,
  });
  // eslint-disable-next-line react-hooks/refs
  cbRef.current = {
    onStartShouldSet,
    onMoveShouldSet,
    onGrant,
    onMove,
    onRelease,
    onTerminate,
  };

  const ref = useRef(null);
  if (ref.current == null) {
    // eslint-disable-next-line react-hooks/refs
    ref.current = PanResponder.create({
      onStartShouldSetPanResponder: (e, gs) => cbRef.current.onStartShouldSet(e, gs),
      onMoveShouldSetPanResponder: (e, gs) => cbRef.current.onMoveShouldSet(e, gs),
      onPanResponderGrant: (e, gs) => cbRef.current.onGrant?.(e, gs),
      onPanResponderMove: (e, gs) => cbRef.current.onMove?.(e, gs),
      onPanResponderRelease: (e, gs) => cbRef.current.onRelease?.(e, gs),
      onPanResponderTerminate: (e, gs) => cbRef.current.onTerminate?.(e, gs),
    }).panHandlers;
  }
  // eslint-disable-next-line react-hooks/refs
  return ref.current;
}

/* ------------------------------------------------------------------ */
/*  Physical knob face (shared by pitch/mod and mixer pan)             */
/* ------------------------------------------------------------------ */
function KnobFace({
  size,
  angle,
  color,
  well = 0,
  ticks = 0,
  ring,
  ringWidth = 1,
  glow,
}) {
  const { C, styles } = useTheme();
  const accent = color || C.blue;
  const ridges = size >= 34 ? 18 : 12;

  const body = (
    <View
      style={[
        styles.knobFace,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: ringWidth,
          borderColor: ring || C.chassisEdge,
          shadowColor: glow || C.shadow,
          shadowOpacity: glow ? 0.9 : 0.55,
        },
      ]}
    >
      {/* knurled grip around the rim */}
      {[...Array(ridges)].map((_, i) => (
        <View
          key={`k${i}`}
          pointerEvents="none"
          style={[
            styles.knobKnurlWrap,
            { transform: [{ rotate: `${(360 / ridges) * i}deg` }] },
          ]}
        >
          <View
            style={[
              styles.knobKnurl,
              {
                width: Math.max(2, Math.round(size * 0.05)),
                height: Math.max(3, Math.round(size * 0.16)),
              },
            ]}
          />
        </View>
      ))}

      {/* specular highlight */}
      <View
        pointerEvents="none"
        style={[
          styles.knobGloss,
          {
            width: size * 0.56,
            height: size * 0.3,
            borderRadius: size * 0.3,
            top: size * 0.08,
            left: size * 0.22,
          },
        ]}
      />

      {/* pointer */}
      <View
        pointerEvents="none"
        style={[styles.knobPointerWrap, { transform: [{ rotate: `${angle}deg` }] }]}
      >
        <View
          style={[
            styles.knobPointerLine,
            {
              width: Math.max(2, Math.round(size * 0.07)),
              height: Math.max(4, Math.round(size * 0.3)),
              marginTop: Math.max(2, Math.round(size * 0.06)),
              backgroundColor: accent,
              shadowColor: accent,
            },
          ]}
        />
      </View>

      {/* centre hub */}
      <View
        pointerEvents="none"
        style={[
          styles.knobHub,
          { width: size * 0.4, height: size * 0.4, borderRadius: size * 0.2 },
        ]}
      />
    </View>
  );

  if (!well && !ticks) return body;

  const outer = size + well * 2;

  return (
    <View
      style={[
        styles.knobWell,
        { width: outer, height: outer, borderRadius: outer / 2, padding: well },
      ]}
    >
      {ticks > 1 &&
        [...Array(ticks)].map((_, i) => (
          <View
            key={`t${i}`}
            pointerEvents="none"
            style={[
              styles.knobTickWrap,
              { transform: [{ rotate: `${-135 + (i / (ticks - 1)) * 270}deg` }] },
            ]}
          >
            <View
              style={[
                styles.knobTick,
                {
                  backgroundColor:
                    i === 0 || i === ticks - 1 ? `${accent}dd` : `${accent}4d`,
                },
              ]}
            />
          </View>
        ))}
      {body}
    </View>
  );
}

/* ------------------------------------------------------------------ */
/*  Vertical fader                                                    */
/* ------------------------------------------------------------------ */
function LogicFader({ value, onValueChange, trackHeight, label, color, db, dbText }) {
  const { C, styles } = useTheme();
  const startNorm = useRef(0);
  const valueRef = useRef(value);
  const capHeight = Math.max(24, Math.min(42, trackHeight * 0.32));
  const accent = color || C.blue;

  useEffect(() => {
    valueRef.current = value;
  });

  const fillHeight = (value / 127) * trackHeight;
  const capTop = trackHeight - fillHeight - capHeight / 2;
  const pct = Math.round((value / 127) * 100);
  const readout = dbText || (db ? volumeToDb(value) : `${pct}%`);

  const panResponder = usePanResponder({
    onMoveShouldSet: () => true,
    onGrant: () => {
      startNorm.current = valueRef.current / 127;
    },
    onMove: (_e, gs) => {
      const next = startNorm.current - gs.dy / trackHeight;
      const clamped = Math.max(0, Math.min(1, next));
      onValueChange(Math.round(clamped * 127));
    },
  });

  return (
    <View style={styles.faderCol}>
      <Text style={[styles.sectionLabel, { color: accent }]}>{label}</Text>
      <View
        style={[
          styles.faderTrack,
          { height: trackHeight, borderColor: `${accent}66` },
        ]}
      >
        <View style={[styles.trackFill, { height: fillHeight, backgroundColor: accent }]}>
          <View style={styles.trackGloss} />
        </View>
        <View style={[styles.capWrap, { top: capTop, height: capHeight }]}>
          <View {...panResponder} style={[styles.cap, { shadowColor: accent }]}>
            <View style={styles.capInner} />
            <View style={[styles.capLine, { backgroundColor: accent }]} />
          </View>
        </View>
      </View>
      <View style={[styles.pctBox, { borderColor: `${accent}66` }]}>
        <Text
          style={[styles.pctText, { color: accent }]}
          numberOfLines={1}
        >
          {readout}
        </Text>
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/*  Rotary pan knob                                                   */
/* ------------------------------------------------------------------ */
function PanKnob({ value, color, onChange, onTap, size }) {
  const { styles } = useTheme();
  const startRef = useRef(0);
  const valueRef = useRef(value);

  useEffect(() => {
    valueRef.current = value;
  });

  const panResponder = usePanResponder({
    onMoveShouldSet: () => true,
    onGrant: () => {
      startRef.current = valueRef.current;
    },
    onMove: (_e, gs) => {
      const next = startRef.current - gs.dy / 1.1;
      onChange(Math.max(0, Math.min(127, Math.round(next))));
    },
    onRelease: (_e, gs) => {
      // Treat a tap (no meaningful drag) on the knob as selecting the voice.
      if (Math.abs(gs.dx) < 5 && Math.abs(gs.dy) < 5) onTap?.();
    },
  });

  const angle = -135 + (value / 127) * 270;

  return (
    <View style={[styles.knobOuter, { width: size, height: size, borderRadius: size / 2 }]}>
      <View {...panResponder} style={{ width: size, height: size }}>
        <KnobFace
          size={size}
          angle={angle}
          color={color}
          ring={`${color}99`}
          ringWidth={2}
          glow={color}
        />
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/*  Mixer channel strip (pan knob + volume fader)                     */
/* ------------------------------------------------------------------ */
function ChannelStrip({
  name,
  color,
  volume,
  pan,
  db,
  meter,
  channelType,
  onVolume,
  onPan,
  onSelect,
  selected,
  faderHeight,
  knobSize,
}) {
  const { C, styles } = useTheme();
  const startNorm = useRef(0);
  const valueRef = useRef(volume);

  useEffect(() => {
    valueRef.current = volume;
  });

  const capHeight = Math.max(16, Math.min(36, faderHeight * 0.3));
  const fillHeight = (volume / 127) * faderHeight;
  const capTop = faderHeight - fillHeight - capHeight / 2;
  const dbLabel = db || volumeToDb(volume);
  const panLabel = stripPanLabel(pan);
  const levels = [0, 1].map((side) => {
    const raw = Array.isArray(meter) ? meter[side] : 0;
    return Math.pow(Math.max(0, Math.min(1, Number(raw) || 0)), 0.6);
  });
  const typeBadge = (() => {
    const type = String(channelType || '').toUpperCase();
    if (!type) return '';
    if (['AUDIO', 'AUDIOTRACK', 'AUDIO_TRACK'].includes(type)) return 'AUD';
    if (['MIDI', 'MIDITRACK', 'MIDI_TRACK'].includes(type)) return 'MID';
    if (type.includes('INSTRUMENT')) return 'INS';
    if (type.startsWith('RETURN')) return 'RTN';
    if (type.startsWith('GROUP')) return 'GRP';
    if (type.startsWith('FX')) return 'FX';
    if (type.startsWith('BUS')) return 'BUS';
    if (type.startsWith('FOLDER') || type === 'SUBPARENT') return 'FLD';
    if (type.startsWith('VCA')) return 'VCA';
    if (type.includes('MASTER') || type === 'MAIN') return 'MST';
    return type.replace(' TRACK', '').slice(0, 3);
  })();

  const volResponder = usePanResponder({
    onMoveShouldSet: () => true,
    onGrant: () => {
      startNorm.current = valueRef.current / 127;
    },
    onMove: (_e, gs) => {
      const next = startNorm.current - gs.dy / faderHeight;
      onVolume(Math.round(Math.max(0, Math.min(1, next)) * 127));
    },
    onRelease: (_e, gs) => {
      // Treat a tap (no meaningful drag) on the fader as selecting the voice.
      if (Math.abs(gs.dx) < 5 && Math.abs(gs.dy) < 5) onSelect();
    },
  });

  return (
    <TouchableOpacity
      style={[
        styles.stripCol,
        selected && { backgroundColor: `${color}1f`, borderColor: `${color}99` },
      ]}
      onPress={onSelect}
      activeOpacity={0.9}
    >
      <View
        style={[
          styles.stripNameBtn,
          selected && { backgroundColor: color, borderColor: color },
        ]}
      >
        <View style={styles.stripNameRow}>
          {typeBadge ? (
            <Text
              style={[
                styles.stripType,
                {
                  color: selected ? C.onAccent : color,
                  backgroundColor: selected ? color : `${color}2E`,
                },
              ]}
            >
              {typeBadge}
            </Text>
          ) : null}
          <Text
            style={[styles.stripName, { color: selected ? C.onAccent : color }]}
            numberOfLines={1}
          >
            {name}
          </Text>
        </View>
      </View>
      <PanKnob value={pan} color={color} onChange={onPan} onTap={onSelect} size={knobSize} />
      <Text style={styles.stripPan}>{panLabel}</Text>
      <View style={styles.stripFaderRow}>
        <View style={[styles.stripTrack, { height: faderHeight, borderColor: `${color}66` }]}>
          <View style={[styles.trackFill, { height: fillHeight, backgroundColor: color }]}>
            <View style={styles.trackGloss} />
          </View>
          <View style={[styles.capWrap, { top: capTop, height: capHeight }]}>
            <View {...volResponder} style={[styles.cap, styles.stripCap, { shadowColor: color }]}>
              <View style={styles.capInner} />
              <View style={[styles.capLine, { backgroundColor: color }]} />
            </View>
          </View>
        </View>
        <View style={[styles.stripMeter, { height: faderHeight }]}>
          {levels.map((level, side) => (
            <View key={side} style={styles.stripMeterCol}>
              <View
                style={[
                  styles.stripMeterFill,
                  {
                    height: `${Math.max(1, level * 100)}%`,
                    backgroundColor:
                      level > 0.92 ? C.red : level > 0.72 ? C.amber : C.green,
                  },
                ]}
              />
            </View>
          ))}
        </View>
      </View>
      <View style={[styles.stripPct, { borderColor: `${color}66` }]}>
        <Text style={[styles.stripPctText, { color }]}>{dbLabel}</Text>
      </View>
    </TouchableOpacity>
  );
}

/* ------------------------------------------------------------------ */
/*  Device battery                                                     */
/* ------------------------------------------------------------------ */
function useDeviceBattery() {
  const [level, setLevel] = useState(null); // 0..1, or null when unknown
  const [charging, setCharging] = useState(false);

  useEffect(() => {
    let mounted = true;
    let releaseWeb = () => {};
    let levelSub = null;
    let stateSub = null;

    if (Platform.OS === 'web') {
      // Browsers expose the Battery Status API directly; expo-battery's web
      // shim always reports a full charge, so it is not used here.
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (nav && typeof nav.getBattery === 'function') {
        nav
          .getBattery()
          .then((battery) => {
            if (!mounted) return;
            const sync = () => {
              setLevel(battery.level);
              setCharging(!!battery.charging);
            };
            sync();
            battery.addEventListener('levelchange', sync);
            battery.addEventListener('chargingchange', sync);
            releaseWeb = () => {
              battery.removeEventListener('levelchange', sync);
              battery.removeEventListener('chargingchange', sync);
            };
          })
          .catch(() => {
            /* battery API unavailable (e.g. Safari / Firefox) */
          });
      }
    } else {
      Battery.getBatteryLevelAsync()
        .then((value) => {
          if (mounted && value >= 0) setLevel(value);
        })
        .catch(() => {});
      Battery.getBatteryStateAsync()
        .then((state) => {
          if (mounted) setCharging(state === Battery.BatteryState.CHARGING);
        })
        .catch(() => {});
      try {
        levelSub = Battery.addBatteryLevelListener(({ batteryLevel: value }) => {
          if (mounted && value >= 0) setLevel(value);
        });
        stateSub = Battery.addBatteryStateListener(({ batteryState }) => {
          if (mounted) setCharging(batteryState === Battery.BatteryState.CHARGING);
        });
      } catch (error) {
        console.log('Battery API unavailable:', error);
      }
    }

    return () => {
      mounted = false;
      releaseWeb();
      if (levelSub) levelSub.remove();
      if (stateSub) stateSub.remove();
    };
  }, []);

  return { level, charging };
}

/* ------------------------------------------------------------------ */
/*  Main App                                                          */
/* ------------------------------------------------------------------ */
export default function App() {
  const systemScheme = useColorScheme();
  const { width: SW, height: SH } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  // ------------------------------------------------------------------
  //  Appearance / preferences
  // ------------------------------------------------------------------
  const [appearanceMode, setAppearanceMode] = useState('System'); // System|Light|Dark
  const [connectionType, setConnectionType] = useState('Auto');
  const [followSelection, setFollowSelection] = useState(true);
  const [hasPickedDaw, setHasPickedDaw] = useState(false);
  const [releaseCheck, setReleaseCheck] = useState({ state: 'idle', tag: '' });

  const darkMode =
    appearanceMode === 'Dark' ||
    (appearanceMode === 'System' && systemScheme !== 'light');
  const C = darkMode ? DARK : LIGHT;
  const styles = useMemo(() => makeStyles(C), [C]);

  // ------------------------------------------------------------------
  //  Mirrored DAW state (iOS parity)
  // ------------------------------------------------------------------
  const [mixerOpen, setMixerOpen] = useState(true);
  const [mixerMaximized, setMixerMaximized] = useState(false);
  const [clipsOpen, setClipsOpen] = useState(false);
  const [banksOpen, setBanksOpen] = useState(false);
  const [dawPickerManual, setDawPickerManual] = useState(true);

  const [trackNames, setTrackNames] = useState([]);
  const [trackCount, setTrackCount] = useState(0);
  const [trackSlots, setTrackSlots] = useState([]);
  const [trackArmed, setTrackArmed] = useState([]);
  const [trackChannelTypes, setTrackChannelTypes] = useState([]);
  const [trackInserts, setTrackInserts] = useState([]);
  const [trackSends, setTrackSends] = useState([]);
  const [trackDeviceParams, setTrackDeviceParams] = useState([]);
  const [trackDeviceParamsTrack, setTrackDeviceParamsTrack] = useState(-1);
  const trackDeviceParamsTrackRef = useRef(-1);
  const [trackMeters, setTrackMeters] = useState([]);
  const [trackDeviceChains, setTrackDeviceChains] = useState([]);
  const [, setMasterMeter] = useState([0, 0]);
  const [scriptBuild, setScriptBuild] = useState('');
  const [, setMainReturnsCount] = useState(2);

  const [mixerVolumes, setMixerVolumes] = useState([...INITIAL_MIXER_VOLUMES]);
  const [mixerPans, setMixerPans] = useState([...INITIAL_MIXER_PANS]);
  const [mixerDbs, setMixerDbs] = useState(Array(MAX_TRACKS).fill(null));
  const [mainFxVolumes, setMainFxVolumes] = useState([...INITIAL_FADER_VALUES]);
  const [mainFxDbs, setMainFxDbs] = useState(Array(6).fill(null));
  const [selectedVoice, setSelectedVoice] = useState(0);

  const [daw, setDaw] = useState('ableton');
  const [dawName, setDawName] = useState('Ableton Live');
  const [availableDaws, setAvailableDaws] = useState([]);
  const [dawCapabilities, setDawCapabilities] = useState({});

  // ------------------------------------------------------------------
  //  Transport / connection UI state
  // ------------------------------------------------------------------
  const [connected, setConnected] = useState(false);
  const [autoConnect, setAutoConnect] = useState(true);
  const [midiAvailable, setMidiAvailable] = useState(null);
  const [midiOutput, setMidiOutput] = useState('');
  const [midiError, setMidiError] = useState('');
  const [availableMidiOutputs, setAvailableMidiOutputs] = useState([]);
  const [midiInput, setMidiInput] = useState('');
  const [serverIp, setServerIp] = useState(DEFAULT_SERVER_HOST);
  const [serverAddressInput, setServerAddressInput] = useState(DEFAULT_SERVER_HOST);
  const serverAddressInputRef = useRef(DEFAULT_SERVER_HOST);
  const [metronomeOn, setMetronomeOn] = useState(false);
  const [recording, setRecording] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { level: batteryLevel, charging: batteryCharging } = useDeviceBattery();
  const [latency, setLatency] = useState(null);
  const [bpm, setBpm] = useState(120);
  const [clockRunning, setClockRunning] = useState(false);
  const [clockAngle, setClockAngle] = useState(0);

  // ------------------------------------------------------------------
  //  Banks (per DAW)
  // ------------------------------------------------------------------
  const [banks, setBanks] = useState(emptyBanks());
  const [activeBankId, setActiveBankId] = useState(null);
  const loadedBankDawRef = useRef(null);

  // ------------------------------------------------------------------
  //  Refs
  // ------------------------------------------------------------------
  const lastLocalMixerEditRef = useRef(0);
  const lastLocalSelectionRef = useRef(0);
  const bankApplyGenerationRef = useRef(0);
  const ws = useRef(null);
  const autoConnectRef = useRef(true);
  const connectWebSocketRef = useRef(null);
  const reconnectTimer = useRef(null);
  const attemptGenRef = useRef(0);
  const raceOffsetRef = useRef(0);
  const lastPongRef = useRef(0);
  const hostCandidatesRef = useRef([DEFAULT_SERVER_HOST]);
  const [hostCandidates, setHostCandidates] = useState([DEFAULT_SERVER_HOST]);
  const activeHostRef = useRef(null);
  const scanInFlightRef = useRef(false);
  const lastScanRef = useRef(0);
  const [localIp, setLocalIp] = useState('');
  const [scanNote, setScanNote] = useState('');

  // Refs mirroring current values for callbacks/closures.
  const dawRef = useRef(daw);
  const trackCountRef = useRef(trackCount);
  const activeVoiceRef = useRef(selectedVoice);
  const followSelectionRef = useRef(followSelection);
  const mixerVolumesRef = useRef(mixerVolumes);
  const mixerPansRef = useRef(mixerPans);
  const mixerDbsRef = useRef(mixerDbs);
  const mainFxVolumesRef = useRef(mainFxVolumes);
  const mainFxDbsRef = useRef(mainFxDbs);
  const trackNamesRef = useRef(trackNames);
  const trackDeviceChainsRef = useRef(trackDeviceChains);
  const banksRef = useRef(banks);
  const activeBankIdRef = useRef(activeBankId);
  const pendingDeviceParamWritesRef = useRef({});
  const buildCandidatesRef = useRef(null);
  const hasPickedDawRef = useRef(hasPickedDaw);
  const connectionTypeRef = useRef(connectionType);

  useEffect(() => { dawRef.current = daw; }, [daw]);
  useEffect(() => { trackCountRef.current = trackCount; }, [trackCount]);
  useEffect(() => { activeVoiceRef.current = selectedVoice; }, [selectedVoice]);
  useEffect(() => { followSelectionRef.current = followSelection; }, [followSelection]);
  useEffect(() => { mixerVolumesRef.current = mixerVolumes; }, [mixerVolumes]);
  useEffect(() => { mixerPansRef.current = mixerPans; }, [mixerPans]);
  useEffect(() => { mixerDbsRef.current = mixerDbs; }, [mixerDbs]);
  useEffect(() => { mainFxVolumesRef.current = mainFxVolumes; }, [mainFxVolumes]);
  useEffect(() => { mainFxDbsRef.current = mainFxDbs; }, [mainFxDbs]);
  useEffect(() => { trackNamesRef.current = trackNames; }, [trackNames]);
  useEffect(() => { trackDeviceChainsRef.current = trackDeviceChains; }, [trackDeviceChains]);
  useEffect(() => { trackDeviceParamsTrackRef.current = trackDeviceParamsTrack; }, [trackDeviceParamsTrack]);
  useEffect(() => { banksRef.current = banks; }, [banks]);
  useEffect(() => { activeBankIdRef.current = activeBankId; }, [activeBankId]);
  useEffect(() => { hasPickedDawRef.current = hasPickedDaw; }, [hasPickedDaw]);
  useEffect(() => { connectionTypeRef.current = connectionType; }, [connectionType]);
  useEffect(() => { serverAddressInputRef.current = serverAddressInput; }, [serverAddressInput]);

  // ------------------------------------------------------------------
  //  Layout / responsive sizing
  // ------------------------------------------------------------------
  const DISPLAY_H = Math.round(Math.max(40, Math.min(50, SH * 0.1)));
  const HEADER_H = Math.round(Math.max(54, Math.min(72, SH * 0.15)));
  const CONTROLS_H = Math.max(
    96,
    SH - insets.top - insets.bottom - 36 - HEADER_H - DISPLAY_H
  );
  const TRACK_H = Math.round(Math.max(56, CONTROLS_H - 84));
  const mixerInlineFader = Math.max(90, CONTROLS_H - 172);
  const mixerFullFader = Math.max(120, SH - insets.top - insets.bottom - 206);

  const portraitLocked = SH > SW * 1.2;
  useEffect(() => {
    try {
      const orientation = globalThis.screen && globalThis.screen.orientation;
      if (orientation && typeof orientation.lock === 'function') {
        orientation.lock('landscape').catch(() => {});
      }
    } catch {
      /* no-op */
    }
  }, []);

  // ------------------------------------------------------------------
  //  Derived UI values
  // ------------------------------------------------------------------
  const activeVoice =
    trackCount > 0 ? Math.min(selectedVoice, Math.max(0, trackCount - 1)) : 0;
  const noTracks = trackCount === 0;
  const selVoice = MIXER_CHANNELS[activeVoice] || MIXER_CHANNELS[0];
  const selVolume = mixerVolumes[activeVoice] ?? 100;
  const selPan = mixerPans[activeVoice] ?? 64;
  const selPanLabel = displayPanLabel(selPan, noTracks);
  const selVolPct = Math.round((selVolume / 127) * 100);
  const selDbText = mixerDbs[activeVoice] || volumeToDb(selVolume);

  // ------------------------------------------------------------------
  //  Helpers
  // ------------------------------------------------------------------
  const toByte = (v, lo, hi) => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return null;
    const clamped = Math.max(lo, Math.min(hi, n));
    return Math.round(((clamped - lo) / (hi - lo)) * 127);
  };
  const toLevel = (v) => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
  };
  const dbTextValue = (v) =>
    typeof v === 'string' && v.toLowerCase().includes('db') ? v : null;

  const clearDawState = useCallback(() => {
    setTrackCount(0);
    setTrackNames([]);
    setTrackSlots([]);
    setTrackArmed([]);
    setTrackChannelTypes([]);
    setTrackInserts([]);
    setTrackSends([]);
    setTrackDeviceParams([]);
    setTrackDeviceParamsTrack(-1);
    trackDeviceParamsTrackRef.current = -1;
    setTrackMeters([]);
    setTrackDeviceChains([]);
    setMasterMeter([0, 0]);
    setScriptBuild('');
    setSelectedVoice(0);
    setMainReturnsCount(2);
    pendingDeviceParamWritesRef.current = {};
  }, []);

  // ------------------------------------------------------------------
  //  Preference loading / persistence
  // ------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const entries = await AsyncStorage.multiGet([
          APPEARANCE_KEY,
          CONNECTION_KEY,
          FOLLOW_KEY,
          PICKED_DAW_KEY,
          DAW_KEY,
        ]);
        if (cancelled) return;
        const map = Object.fromEntries(entries);
        if (['System', 'Light', 'Dark'].includes(map[APPEARANCE_KEY])) {
          setAppearanceMode(map[APPEARANCE_KEY]);
        }
        if (['Auto', 'Cable / USB', 'Wi-Fi / Hotspot', 'Manual'].includes(map[CONNECTION_KEY])) {
          setConnectionType(map[CONNECTION_KEY]);
        }
        if (map[FOLLOW_KEY] === '0' || map[FOLLOW_KEY] === 'false') {
          setFollowSelection(false);
        } else if (map[FOLLOW_KEY] === '1' || map[FOLLOW_KEY] === 'true') {
          setFollowSelection(true);
        }
        if (map[PICKED_DAW_KEY] === '1' || map[PICKED_DAW_KEY] === 'true') {
          setHasPickedDaw(true);
          hasPickedDawRef.current = true;
        }
        if (typeof map[DAW_KEY] === 'string' && map[DAW_KEY]) {
          setDaw(map[DAW_KEY]);
          dawRef.current = map[DAW_KEY];
          setDawName(dawBadge(map[DAW_KEY]));
        }
      } catch {
        /* prefs are best-effort */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    AsyncStorage.setItem(APPEARANCE_KEY, appearanceMode).catch(() => {});
  }, [appearanceMode]);
  useEffect(() => {
    AsyncStorage.setItem(CONNECTION_KEY, connectionType).catch(() => {});
  }, [connectionType]);
  useEffect(() => {
    AsyncStorage.setItem(FOLLOW_KEY, followSelection ? '1' : '0').catch(() => {});
  }, [followSelection]);

  // Load per-DAW banks on DAW changes.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const state = await loadBankState(daw);
      if (cancelled) return;
      loadedBankDawRef.current = daw;
      setBanks(state.banks);
      setActiveBankId(state.active);
      banksRef.current = state.banks;
      activeBankIdRef.current = state.active;
    })();
    return () => {
      cancelled = true;
    };
  }, [daw]);

  // Persist bank changes for the currently loaded DAW.
  useEffect(() => {
    if (loadedBankDawRef.current !== daw) return;
    saveBankState(daw, banks, activeBankId);
  }, [daw, banks, activeBankId]);

  // First-launch picker is shown automatically until a DAW is picked/dismissed.
  const dawPickerOpen = dawPickerManual || (!hasPickedDaw && availableDaws.length > 0);

  // Release check (once).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setReleaseCheck({ state: 'checking', tag: '' });
        const res = await fetch(RELEASE_API, {
          headers: { Accept: 'application/vnd.github+json' },
        });
        if (!res.ok) throw new Error(String(res.status));
        const json = await res.json();
        const tag = String(json.tag_name || '').replace(/^v/i, '');
        if (cancelled) return;
        if (tag && tag !== APP_VERSION) {
          setReleaseCheck({ state: 'newer', tag });
        } else {
          setReleaseCheck({ state: 'upToDate', tag: tag || APP_VERSION });
        }
      } catch {
        if (!cancelled) setReleaseCheck({ state: 'failed', tag: '' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ------------------------------------------------------------------
  //  Bridge send helpers
  // ------------------------------------------------------------------
  const sendRaw = useCallback((payload) => {
    const socket = ws.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }, []);

  const sendMessage = useCallback(
    (type, control = null, value = null, ch = null) => {
      sendRaw({
        type,
        control,
        value,
        channel: ch ?? activeVoiceRef.current,
      });
    },
    [sendRaw]
  );

  // ------------------------------------------------------------------
  //  Mixer state application (iOS parity)
  // ------------------------------------------------------------------
  const applyMixerState = useCallback((message) => {
    const rawTracks =
      (Array.isArray(message.tracks) && message.tracks) ||
      (Array.isArray(message.channels) && message.channels) ||
      (Array.isArray(message.strips) && message.strips) ||
      (Array.isArray(message.mixer_channels) && message.mixer_channels) ||
      [];
    if (!rawTracks.length) return;

    // DAW filtering: payloads without `daw` are Ableton.
    const source = typeof message.daw === 'string' ? message.daw : '';
    if (source) {
      if (source.toLowerCase() !== dawRef.current.toLowerCase()) return;
    } else if (dawRef.current.toLowerCase() !== 'ableton') {
      return;
    }

    if (typeof message.metronome === 'boolean') setMetronomeOn(message.metronome);
    if (typeof message.playing === 'boolean') setClockRunning(message.playing);
    if (typeof message.record_mode === 'boolean') setRecording(message.record_mode);
    if (Number.isFinite(Number(message.tempo)) && Number(message.tempo) > 0) {
      setBpm(Math.round(Number(message.tempo) * 10) / 10);
    }
    if (typeof message.script_build === 'string' && message.script_build) {
      setScriptBuild(message.script_build);
    }

    const tracks = rawTracks
      .filter((t) => t && typeof t === 'object')
      .slice(0, MAX_TRACKS);

    // Follow DAW selection unless we just selected locally.
    if (Number.isInteger(message.selected) && message.selected >= 0) {
      if (message.selected !== trackDeviceParamsTrackRef.current) {
        setTrackDeviceParams([]);
        setTrackDeviceParamsTrack(-1);
        trackDeviceParamsTrackRef.current = -1;
      }
      const localPick = Date.now() - lastLocalSelectionRef.current < 800;
      if (
        !localPick &&
        followSelectionRef.current &&
        message.selected < MAX_TRACKS
      ) {
        setSelectedVoice(message.selected);
      }
    }

    // Clip slots and armed state update regardless of mixer-edit grace.
    const slotsByTrack = tracks.map((track) => {
      const rawSlots = Array.isArray(track.slots) ? track.slots : [];
      return rawSlots
        .filter((s) => s && typeof s === 'object')
        .map((slot) => ({
          hasClip: slot.has_clip === true,
          playing: slot.playing === true,
          recording: slot.recording === true,
        }));
    });
    const armedByTrack = tracks.map((track) => track.armed === true);
    setTrackSlots(slotsByTrack);
    setTrackArmed(armedByTrack);

    // Meters update regardless of mixer-edit grace.
    if (Array.isArray(message.meters)) {
      setTrackMeters(
        message.meters.slice(0, MAX_TRACKS).map((entry) => {
          const pair = Array.isArray(entry) ? entry : [];
          return [toLevel(pair[0]), toLevel(pair[1])];
        })
      );
    }
    if (Array.isArray(message.master_meter)) {
      setMasterMeter([
        toLevel(message.master_meter[0]),
        toLevel(message.master_meter[1]),
      ]);
    }

    // Channel hints (keep last known when frame carries none).
    const reportsHints = tracks.some(
      (t) => t.channel_type != null || t.inserts != null || t.sends != null
    );
    if (reportsHints) {
      setTrackChannelTypes(
        tracks.map((t) =>
          typeof t.channel_type === 'string' ? t.channel_type.toUpperCase() : ''
        )
      );
      setTrackInserts(
        tracks.map((t) =>
          Array.isArray(t.inserts)
            ? t.inserts.filter((x) => typeof x === 'string')
            : []
        )
      );
      setTrackSends(
        tracks.map((t) =>
          Array.isArray(t.sends)
            ? t.sends.filter((x) => typeof x === 'string')
            : []
        )
      );
    }

    // Focused insert/send params for one track.
    for (let index = 0; index < tracks.length; index += 1) {
      const raw = tracks[index].device_params;
      if (!Array.isArray(raw)) continue;
      const params = raw
        .filter((p) => p && typeof p === 'object')
        .map((entry, paramIndex) => ({
          name:
            typeof entry.name === 'string' && entry.name
              ? entry.name
              : `PARAM ${paramIndex + 1}`,
          value: toLevel(entry.value),
          text: typeof entry.text === 'string' ? entry.text : '',
        }));
      setTrackDeviceParams(params);
      setTrackDeviceParamsTrack(index);
      trackDeviceParamsTrackRef.current = index;
      break;
    }

    // Track count and names (merge: keep real names over generic placeholders).
    setTrackCount(tracks.length);
    setTrackNames((existing) =>
      tracks.map((track, index) => {
        const raw =
          track.name ||
          track.track_name ||
          track.channel_name ||
          track.label ||
          '';
        const name = typeof raw === 'string' ? raw : '';
        if (
          isGenericTrackName(name) &&
          index < existing.length &&
          existing[index] &&
          !isGenericTrackName(existing[index])
        ) {
          return existing[index];
        }
        return name || `CH ${index + 1}`;
      })
    );

    // Device chains (instrument + effects), publish only when changed.
    // Preserve recent local param writes so server echoes don't fight drags.
    const rawPending = pendingDeviceParamWritesRef.current || {};
    const pendingCutoff = Date.now() - 500;
    const pendingWrites = {};
    for (const [key, entry] of Object.entries(rawPending)) {
      if (entry && entry.at > pendingCutoff) pendingWrites[key] = entry;
    }
    pendingDeviceParamWritesRef.current = pendingWrites;
    const chains = tracks.map((track, trackIndex) => {
      const rawDevices = Array.isArray(track.devices) ? track.devices : [];
      return rawDevices
        .filter((d) => d && typeof d === 'object')
        .map((device, deviceIndex) => ({
          name: typeof device.name === 'string' ? device.name : '',
          params: (Array.isArray(device.params) ? device.params : [])
            .filter((p) => p && typeof p === 'object')
            .map((p, paramIndex) => {
              let value = toLevel(p.value);
              const writeKey = `${trackIndex}:${deviceIndex}:${paramIndex}`;
              const pending = pendingWrites[writeKey];
              if (pending) {
                if (
                  Math.abs(pending.value - value) <= 0.0005 ||
                  Date.now() - pending.at <= 500
                ) {
                  value = pending.value;
                  delete pendingWrites[writeKey];
                } else {
                  delete pendingWrites[writeKey];
                }
              }
              const minimum = Number.isFinite(Number(p.min)) ? Number(p.min) : 0;
              const maximum = Number.isFinite(Number(p.max)) ? Number(p.max) : 1;
              return {
                name:
                  typeof p.name === 'string' && p.name
                    ? p.name
                    : `P${paramIndex + 1}`,
                value,
                text: typeof p.text === 'string' ? p.text : '',
                minimum,
                maximum,
                raw: Number.isFinite(Number(p.raw))
                  ? Number(p.raw)
                  : minimum + value * (maximum - minimum),
              };
            }),
        }));
    });
    setTrackDeviceChains((prev) => {
      try {
        if (JSON.stringify(prev) === JSON.stringify(chains)) return prev;
      } catch {
        /* fall through */
      }
      return chains;
    });

    // Mixer volumes/pans/dBs: honor local edit grace.
    if (Date.now() - lastLocalMixerEditRef.current >= 1500) {
      setMixerVolumes((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(100);
        tracks.forEach((track, i) => {
          const byte = toByte(
            track.volume != null ? track.volume : track.level,
            0,
            1
          );
          if (byte !== null) next[i] = byte;
        });
        return next;
      });
      setMixerPans((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(64);
        tracks.forEach((track, i) => {
          const byte = toByte(
            track.pan != null ? track.pan : track.pan_value,
            -1,
            1
          );
          if (byte !== null) next[i] = byte;
        });
        return next;
      });
      setMixerDbs((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(null);
        tracks.forEach((track, i) => {
          const text = dbTextValue(track.db) || dbTextValue(track.db_text);
          if (text) next[i] = text;
        });
        return next;
      });
    }

    // Returns + master into the 6-slot model (returns 0..4, master at 5).
    const returns = Array.isArray(message.returns)
      ? message.returns.filter((r) => r && typeof r === 'object')
      : [];
    const mainReturns = returns.slice(0, 5);
    const master = message.master && typeof message.master === 'object' ? message.master : null;
    if (mainReturns.length) setMainReturnsCount(mainReturns.length);

    setMainFxVolumes((prev) => {
      const next = prev.length >= 6 ? [...prev] : [...INITIAL_FADER_VALUES];
      mainReturns.forEach((r, i) => {
        const byte = toByte(r.volume, 0, 1);
        if (byte !== null) next[i] = byte;
      });
      if (master) {
        const byte = toByte(
          master.volume != null ? master.volume : master.level,
          0,
          1
        );
        if (byte !== null) next[5] = byte;
      }
      return next;
    });
    setMainFxDbs((prev) => {
      const next = prev.length >= 6 ? [...prev] : Array(6).fill(null);
      mainReturns.forEach((r, i) => {
        const text = dbTextValue(r.db);
        if (text) next[i] = text;
      });
      if (master) {
        const text = dbTextValue(master.db) || dbTextValue(master.db_text);
        if (text) next[5] = text;
      }
      return next;
    });
  }, []);

  // ------------------------------------------------------------------
  //  UI actions (iOS parity)
  // ------------------------------------------------------------------
  const openReleases = useCallback(() => {
    Linking.openURL(RELEASES_URL).catch(() => {});
  }, []);

  const selectTrack = useCallback(
    (index) => {
      if (!Number.isInteger(index) || index < 0 || index >= trackCountRef.current) {
        return;
      }
      setSelectedVoice(index);
      if (followSelectionRef.current) {
        lastLocalSelectionRef.current = Date.now();
        sendMessage('select_track', 0, index, index);
      }
    },
    [sendMessage]
  );

  const handleMixerVolume = useCallback(
    (index, val) => {
      lastLocalMixerEditRef.current = Date.now();
      setMixerVolumes((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(100);
        next[index] = val;
        return next;
      });
      setMixerDbs((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(null);
        next[index] = null;
        return next;
      });
      sendMessage('cc', 7, Math.round(val), midiChannelForTrack(index));
    },
    [sendMessage]
  );

  const handleMixerPan = useCallback(
    (index, val) => {
      lastLocalMixerEditRef.current = Date.now();
      setMixerPans((prev) => {
        const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(64);
        next[index] = val;
        return next;
      });
      sendMessage('cc', 10, Math.round(val), midiChannelForTrack(index));
    },
    [sendMessage]
  );

  const handleFaderChange = useCallback(
    (index, val) => {
      lastLocalMixerEditRef.current = Date.now();
      setMainFxVolumes((prev) => {
        const next = prev.length >= 6 ? [...prev] : [...INITIAL_FADER_VALUES];
        next[index] = val;
        return next;
      });
      setMainFxDbs((prev) => {
        const next = prev.length >= 6 ? [...prev] : Array(6).fill(null);
        next[index] = null;
        return next;
      });
      const cc = FADER_SLOTS.find((s) => s.index === index)?.cc ?? (index === 5 ? 7 : 91);
      sendMessage('cc', cc, Math.round(val), MAIN_FX_CHANNEL);
    },
    [sendMessage]
  );

  const sendClip = useCallback(
    (track, slot, action) => {
      sendRaw({ type: 'clip', track, slot, action });
    },
    [sendRaw]
  );

  const requestDevice = useCallback(
    (kind, slot) => {
      setTrackDeviceParams([]);
      setTrackDeviceParamsTrack(activeVoiceRef.current);
      trackDeviceParamsTrackRef.current = activeVoiceRef.current;
      sendRaw({ type: 'select_device', kind, slot });
    },
    [sendRaw]
  );

  const setDeviceParam = useCallback(
    (track, device, param, value) => {
      const normalised = Math.max(0, Math.min(1, Number(value) || 0));
      pendingDeviceParamWritesRef.current[`${track}:${device}:${param}`] = {
        value: normalised,
        at: Date.now(),
      };
      // Optimistic update for chain controls so the slider tracks under the finger.
      setTrackDeviceChains((prev) => {
        if (!prev[track] || !prev[track][device] || !prev[track][device].params[param]) {
          return prev;
        }
        const next = prev.map((chain, ti) =>
          ti !== track
            ? chain
            : chain.map((dev, di) => {
                if (di !== device) return dev;
                const params = dev.params.map((p, pi) => {
                  if (pi !== param) return p;
                  const min = Number.isFinite(p.minimum) ? p.minimum : 0;
                  const max = Number.isFinite(p.maximum) ? p.maximum : 1;
                  return {
                    ...p,
                    value: normalised,
                    raw: min + normalised * (max - min),
                  };
                });
                return { ...dev, params };
              })
        );
        return next;
      });
      sendRaw({ type: 'device_param', track, device, param, value: normalised });
    },
    [sendRaw]
  );

  const toggleRecord = useCallback(() => {
    setRecording((prev) => {
      const next = !prev;
      sendMessage('record', 0, next ? 1 : 0);
      return next;
    });
  }, [sendMessage]);

  const stopTransport = useCallback(() => {
    setClockRunning(false);
    sendRaw({ type: 'stop' });
  }, [sendRaw]);

  const syncSavedDaw = useCallback(() => {
    const saved = dawRef.current;
    if (saved) {
      sendRaw({ type: 'set_daw', daw: saved });
    }
  }, [sendRaw]);

  const selectDaw = useCallback(
    (id) => {
      if (!id) return;
      AsyncStorage.setItem(DAW_KEY, id).catch(() => {});
      AsyncStorage.setItem(PICKED_DAW_KEY, '1').catch(() => {});
      setHasPickedDaw(true);
      hasPickedDawRef.current = true;
      if (id !== dawRef.current) {
        setDaw(id);
        dawRef.current = id;
        const option = (Array.isArray(availableDaws) ? availableDaws : []).find(
          (d) => d.id === id
        );
        setDawName(option?.name || dawBadge(id));
        clearDawState();
      }
      sendRaw({ type: 'set_daw', daw: id });
      // Like iOS: picking a DAW while disconnected should kick off connection.
      if (!ws.current) {
        autoConnectRef.current = true;
        setAutoConnect(true);
        (async () => {
          const builder = buildCandidatesRef.current;
          const candidates = builder
            ? await builder()
            : [...hostCandidatesRef.current];
          hostCandidatesRef.current = candidates;
          setHostCandidates(candidates);
          connectWebSocketRef.current?.();
        })();
      }
      setDawPickerManual(false);
    },
    [availableDaws, clearDawState, sendRaw]
  );

  const dismissDawPicker = useCallback(() => {
    if (!hasPickedDawRef.current) {
      AsyncStorage.setItem(PICKED_DAW_KEY, '1').catch(() => {});
      setHasPickedDaw(true);
      hasPickedDawRef.current = true;
    }
    setDawPickerManual(false);
  }, []);

  // ------------------------------------------------------------------
  //  Bank actions
  // ------------------------------------------------------------------
  const applyBankSnapshot = useCallback(
    (snapshot) => {
      if (!snapshot) return;
      bankApplyGenerationRef.current += 1;
      const generation = bankApplyGenerationRef.current;
      lastLocalMixerEditRef.current = Date.now();

      const count = Math.max(trackCountRef.current, 0);
      (snapshot.volumes || []).forEach((value, index) => {
        if (index >= count) return;
        const clamped = Math.max(0, Math.min(127, Math.round(Number(value) || 0)));
        setMixerVolumes((prev) => {
          const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(100);
          next[index] = clamped;
          return next;
        });
        setMixerDbs((prev) => {
          const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(null);
          next[index] = null;
          return next;
        });
        sendMessage('cc', 7, clamped, midiChannelForTrack(index));
      });
      (snapshot.pans || []).forEach((value, index) => {
        if (index >= count) return;
        const clamped = Math.max(0, Math.min(127, Math.round(Number(value) || 64)));
        setMixerPans((prev) => {
          const next = prev.length >= MAX_TRACKS ? [...prev] : Array(MAX_TRACKS).fill(64);
          next[index] = clamped;
          return next;
        });
        sendMessage('cc', 10, clamped, midiChannelForTrack(index));
      });

      let fxStored = Array.isArray(snapshot.fxVolumes) ? [...snapshot.fxVolumes] : [];
      if (fxStored.length === 3) {
        fxStored = [fxStored[0], fxStored[1], 0, 0, 0, fxStored[2]];
      }
      while (fxStored.length < 6) fxStored.push(0);
      fxStored = fxStored.slice(0, 6);
      fxStored.forEach((value, index) => {
        const clamped = Math.max(0, Math.min(127, Math.round(Number(value) || 0)));
        setMainFxVolumes((prev) => {
          const next = prev.length >= 6 ? [...prev] : [...INITIAL_FADER_VALUES];
          next[index] = clamped;
          return next;
        });
        setMainFxDbs((prev) => {
          const next = prev.length >= 6 ? [...prev] : Array(6).fill(null);
          next[index] = null;
          return next;
        });
        const cc = FADER_SLOTS.find((s) => s.index === index)?.cc ?? (index === 5 ? 7 : 91);
        sendMessage('cc', cc, clamped, MAIN_FX_CHANNEL);
      });

      const entries = Array.isArray(snapshot.devices) ? snapshot.devices : [];
      const batchSize = 12;
      for (let offset = 0; offset < entries.length; offset += batchSize) {
        const batch = entries.slice(offset, offset + batchSize);
        const delay = (offset / batchSize) * 30;
        setTimeout(() => {
          if (generation !== bankApplyGenerationRef.current) return;
          batch.forEach((entry) => {
            if (!entry) return;
            setDeviceParam(entry.track, entry.device, entry.param, entry.value);
          });
        }, delay);
      }
    },
    [sendMessage, setDeviceParam]
  );

  const recallBank = useCallback(
    (id) => {
      const bank = banksRef.current[id];
      if (!bank || !bank.snapshot) return;
      applyBankSnapshot(bank.snapshot);
      setActiveBankId(id);
      activeBankIdRef.current = id;
    },
    [applyBankSnapshot]
  );

  const saveBank = useCallback((id) => {
    const snapshot = captureBankSnapshot({
      volumes: mixerVolumesRef.current,
      pans: mixerPansRef.current,
      fxVolumes: mainFxVolumesRef.current,
      deviceChains: trackDeviceChainsRef.current,
    });
    setBanks((prev) => {
      const next = prev.map((b) => ({ ...b }));
      const prior = next[id] || { id };
      next[id] = {
        ...prior,
        id,
        snapshot,
        baseline: prior.baseline || snapshot,
        savedAt: new Date().toISOString(),
      };
      banksRef.current = next;
      return next;
    });
    setActiveBankId(id);
    activeBankIdRef.current = id;
  }, []);

  const resetBank = useCallback(
    (id) => {
      const bank = banksRef.current[id];
      if (!bank || !bank.baseline) return;
      setBanks((prev) => {
        const next = prev.map((b) => ({ ...b }));
        next[id] = { ...next[id], snapshot: bank.baseline };
        banksRef.current = next;
        return next;
      });
      applyBankSnapshot(bank.baseline);
      setActiveBankId(id);
      activeBankIdRef.current = id;
    },
    [applyBankSnapshot]
  );

  const deleteBank = useCallback((id) => {
    setBanks((prev) => {
      const next = prev.map((b) => ({ ...b }));
      next[id] = { id, name: null, snapshot: null, baseline: null, savedAt: null };
      banksRef.current = next;
      return next;
    });
    if (activeBankIdRef.current === id) {
      setActiveBankId(null);
      activeBankIdRef.current = null;
    }
  }, []);

  const renameBank = useCallback((id, name) => {
    setBanks((prev) => {
      const next = prev.map((b) => ({ ...b }));
      const trimmed = String(name || '').trim();
      next[id] = { ...next[id], name: trimmed || null };
      banksRef.current = next;
      return next;
    });
  }, []);

  // ------------------------------------------------------------------
  //  Connection candidates / scanning / websocket
  // ------------------------------------------------------------------
  const buildCandidates = useCallback(async () => {
    const list = [];
    const push = (host) => {
      const trimmed = String(host || '').trim();
      if (trimmed && !list.includes(trimmed)) list.push(trimmed);
    };
    let saved = '';
    try {
      saved = (await AsyncStorage.getItem(STORAGE_KEY)) || serverAddressInputRef.current;
    } catch {
      saved = serverAddressInputRef.current;
    }

    const type = connectionTypeRef.current;
    if (type === 'Manual') {
      push(saved);
      return list;
    }
    if (type === 'Cable / USB') {
      push(saved);
      USB_TETHER_HOSTS.forEach((h) => push(h));
      push(MDNS_HOST);
      return list;
    }
    if (type === 'Wi-Fi / Hotspot') {
      push(saved);
      EMULATOR_HOSTS.forEach((h) => push(h));
      push(MDNS_HOST);
      if (typeof window !== 'undefined' && window.location) {
        push(window.location.hostname);
      }
      return list;
    }
    // Auto: try every path.
    push(saved);
    EMULATOR_HOSTS.forEach((h) => push(h));
    if (typeof window !== 'undefined' && window.location) {
      push(window.location.hostname);
    }
    USB_TETHER_HOSTS.forEach((h) => push(h));
    push(MDNS_HOST);
    push(DEFAULT_SERVER_HOST);
    return list;
  }, []);
  useEffect(() => {
    buildCandidatesRef.current = buildCandidates;
  }, [buildCandidates]);

  const readWifiAddress = useCallback(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const address = await Network.getIpAddressAsync();
        if (isIPv4(address) && !address.startsWith('0.')) return address;
      } catch (error) {
        setScanNote(`Wi-Fi check failed: ${error?.message || error}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return '';
  }, []);

  const scanLanHosts = useCallback(async () => {
    if (IS_WEB) return [];
    const type = connectionTypeRef.current;
    if (type === 'Manual') return [];
    const bases = [];
    const address = await readWifiAddress();
    setLocalIp(address);
    if (address) bases.push(subnetBase(address));
    try {
      const saved = await AsyncStorage.getItem(STORAGE_KEY);
      if (isIPv4(saved)) bases.push(subnetBase(saved));
    } catch {
      /* optional */
    }
    const subnets = [...new Set(bases.filter(Boolean))];
    for (const base of subnets) {
      setScanNote(`Scanning ${base}.0/24 for the bridge…`);
      const found = await sweepSubnet(base, address);      if (found.length) {
        setScanNote(`Found the bridge at ${found[0]}`);
        return found;
      }
    }
    setScanNote(
      subnets.length
        ? 'No bridge answered on any local subnet — is the bridge running on the laptop?'
        : type === 'Cable / USB'
          ? 'Waiting for the USB cable link — enable USB tethering and make sure the desktop bridge is running.'
          : 'Could not read this phone’s local network address — type the laptop’s IP below.'
    );
    return [];
  }, [readWifiAddress]);

  const connectWebSocket = useCallback(() => {
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const generation = (attemptGenRef.current += 1);
    const candidates = hostCandidatesRef.current;
    const scheduleRetry = (delay, advanceBatch = false) => {
      if (!autoConnectRef.current) return;
      if (generation !== attemptGenRef.current) return;
      if (advanceBatch && candidates.length) {
        raceOffsetRef.current =
          (raceOffsetRef.current + 4) % candidates.length;
      }
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      reconnectTimer.current = setTimeout(
        () => connectWebSocketRef.current?.(),
        delay
      );
    };
    if (!candidates.length) {
      scheduleRetry(RETRY_DELAY);
      return;
    }

    const pending = new Set();
    let adopted = false;

    if (
      !IS_WEB &&
      !ws.current &&
      !scanInFlightRef.current &&
      Date.now() - lastScanRef.current > 6000 &&
      connectionTypeRef.current !== 'Manual'
    ) {
      scanInFlightRef.current = true;
      lastScanRef.current = Date.now();
      const typeForScan = connectionTypeRef.current;
      scanLanHosts()
        .then((found) => {
          scanInFlightRef.current = false;
          // Not tied to race generation: retries bump it frequently while a
          // subnet sweep is still running. Accept results if we're still
          // trying to connect on the same path and haven't connected yet.
          if (
            !found.length ||
            !autoConnectRef.current ||
            ws.current ||
            connectionTypeRef.current !== typeForScan
          ) {
            return;
          }
          raceOffsetRef.current = 0;
          const merged = [
            ...found,
            ...hostCandidatesRef.current.filter((host) => !found.includes(host)),
          ];
          hostCandidatesRef.current = merged;
          setHostCandidates(merged);
          if (!ws.current && autoConnectRef.current) {
            connectWebSocketRef.current?.();
          }
        })
        .catch(() => {
          scanInFlightRef.current = false;
        });
    }

    const batchSize = 4;
    const offset = raceOffsetRef.current % candidates.length;
    const raceList = [];
    for (let i = 0; i < candidates.length && raceList.length < batchSize; i += 1) {
      const host = candidates[(offset + i) % candidates.length];
      if (!raceList.includes(host)) raceList.push(host);
    }
    const raceTimer = setTimeout(() => {
      if (generation !== attemptGenRef.current || adopted) return;
      pending.forEach((s) => {
        try {
          s.close();
        } catch {
          /* already gone */
        }
      });
      scheduleRetry(RETRY_DELAY, true);
    }, RACE_TIMEOUT);

    raceList.forEach((host) => {
      let socket;
      try {
        socket = new WebSocket(`ws://${host}:${SERVER_PORT}`);
      } catch (error) {
        console.log('Failed to create WebSocket for', host, error);
        return;
      }
      pending.add(socket);
      socket.onopen = () => {
        if (generation !== attemptGenRef.current || adopted) {
          try {
            socket.close();
          } catch {
            /* noop */
          }
          return;
        }
        adopted = true;
        raceOffsetRef.current = 0;
        clearTimeout(raceTimer);
        pending.forEach((other) => {
          if (other !== socket) {
            other.onopen = null;
            other.onmessage = null;
            other.onerror = null;
            other.onclose = null;
            try {
              other.close();
            } catch {
              /* noop */
            }
          }
        });
        pending.clear();
        ws.current = socket;
        activeHostRef.current = host;
        setServerIp(host);
        setConnected(true);
        setMidiAvailable(null);
        AsyncStorage.setItem(STORAGE_KEY, host).catch(() => {});
        serverAddressInputRef.current = host;
        setServerAddressInput(host);
        lastPongRef.current = Date.now();
        // Push persisted DAW choice to a freshly connected bridge.
        syncSavedDaw();

        socket.onmessage = (event) => {
          lastPongRef.current = Date.now();
          try {
            const message = JSON.parse(event.data);
            const type = message?.type;
            if (type === 'status') {
              if (typeof message.midi_available === 'boolean') {
                setMidiAvailable(message.midi_available);
              } else if (message.midi_available != null) {
                setMidiAvailable(!!message.midi_available);
              }
              setMidiOutput(message.midi_output || '');
              setMidiError(message.midi_error || '');
              setAvailableMidiOutputs(
                Array.isArray(message.available_outputs)
                  ? message.available_outputs.filter((x) => typeof x === 'string')
                  : []
              );
              if (typeof message.daw === 'string' && message.daw) {
                if (message.daw !== dawRef.current) {
                  clearDawState();
                }
                setDaw(message.daw);
                dawRef.current = message.daw;
              }
              if (typeof message.daw_name === 'string' && message.daw_name) {
                setDawName(message.daw_name);
              }
              if (Array.isArray(message.daws)) {
                setAvailableDaws(
                  message.daws
                    .filter((d) => d && typeof d.id === 'string' && typeof d.name === 'string')
                    .map((d) => ({ id: d.id, name: d.name }))
                );
              }
              if (message.capabilities && typeof message.capabilities === 'object') {
                setDawCapabilities(message.capabilities);
              }
            } else if (type === 'pong') {
              const sentAt = Number(message.t);
              if (Number.isFinite(sentAt)) {
                setLatency(Math.max(0, Date.now() - sentAt));
              }
            } else if (type === 'track_names') {
              const names = Array.isArray(message.names) ? message.names : [];
              const incoming = names.map((name) =>
                typeof name === 'string' ? name : ''
              );
              setTrackNames((existing) =>
                incoming.map((name, i) =>
                  isGenericTrackName(name) &&
                  i < existing.length &&
                  existing[i] &&
                  !isGenericTrackName(existing[i])
                    ? existing[i]
                    : name
                )
              );
            } else if (type === 'mixer_state') {
              applyMixerState(message);
            } else if (type === 'input') {
              setMidiInput(typeof message.name === 'string' ? message.name : '');
            }
          } catch (error) {
            console.log('Invalid message from MIDI bridge:', error);
          }
        };
        socket.onerror = (e) => {
          console.log('WebSocket Error: ', e.message);
        };
        socket.onclose = (e) => {
          if (ws.current !== socket) return;
          ws.current = null;
          if (generation !== attemptGenRef.current) return;
          setConnected(false);
          setMidiAvailable(false);
          setMidiOutput('');
          setMidiInput('');
          setMidiError('');
          setAvailableMidiOutputs([]);
          setLatency(null);
          raceOffsetRef.current = 0;
          scheduleRetry(RETRY_DELAY);
        };
      };
      socket.onerror = () => {};
      socket.onclose = () => {
        pending.delete(socket);
        if (ws.current === socket) return;
        if (!adopted && !pending.size) {
          clearTimeout(raceTimer);
          scheduleRetry(RETRY_DELAY, true);
        }
      };
    });
    if (!pending.size && !adopted) {
      clearTimeout(raceTimer);
      scheduleRetry(RETRY_DELAY, true);
    }
  }, [applyMixerState, clearDawState, scanLanHosts, syncSavedDaw]);

  useEffect(() => {
    connectWebSocketRef.current = connectWebSocket;
  }, [connectWebSocket]);

  // Boot and reconnect-on-connection-type change.
  useEffect(() => {
    let cancelled = false;
    let bootTimer = null;
    (async () => {
      const candidates = await buildCandidates();
      if (cancelled) return;
      hostCandidatesRef.current = candidates;
      setHostCandidates(candidates);
      bootTimer = setTimeout(() => connectWebSocketRef.current?.(), 0);
    })();
    return () => {
      cancelled = true;
      if (bootTimer) clearTimeout(bootTimer);
    };
  }, [buildCandidates, connectionType]);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (ws.current) {
        const socket = ws.current;
        ws.current = null;
        socket.close();
      }
    };
  }, []);

  /* Round-trip latency measured against the bridge, plus a watchdog: a
     socket that stops answering pongs for ~7.5s is silently dead (Wi-Fi
     dropped, cable unplugged, or switched networks) - close it so
     auto-discovery takes over immediately instead of waiting for a TCP
     timeout minutes later. */
  useEffect(() => {
    if (!connected) return undefined;
    const ping = () => {
      const socket = ws.current;
      if (socket?.readyState === WebSocket.OPEN) {
        if (Date.now() - lastPongRef.current > WATCHDOG_TIMEOUT) {
          console.log('Bridge stopped answering - reconnecting');
          try {
            socket.close();
          } catch {
            /* already closing */
          }
          return;
        }
        socket.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      }
    };
    lastPongRef.current = Date.now();
    ping();
    const timer = setInterval(ping, PING_INTERVAL);
    return () => clearInterval(timer);
  }, [connected]);

  /* A new network path should reconnect instantly: the browser 'online'
     event fires when a network comes back, Expo's network-state listener
     fires when Wi-Fi, a hotspot or a USB-tether interface comes up, and
     AppState 'active' fires when a native app returns to the foreground.
     A healthy socket (answered a ping in the last 5s) is left alone;
     anything dead or stale is re-raced now. */
  useEffect(() => {
    const reconnectIfStale = () => {
      if (!autoConnectRef.current) return;
      if (ws.current && Date.now() - lastPongRef.current < HEALTHY_PING_MS) return;
      const socket = ws.current;
      if (socket) {
        ws.current = null;
        try {
          socket.close();
        } catch {
          /* noop */
        }
      }
      connectWebSocketRef.current?.();
    };
    const onAppState = (state) => {
      if (state === 'active') reconnectIfStale();
    };
    const appSub = AppState.addEventListener('change', onAppState);
    const onOnline = () => reconnectIfStale();
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', onOnline);
    }
    /* iOS does not emit window 'online' for a USB-tether interface, so ask
       expo-network for path changes too. It fires for Wi-Fi, hotspot and
       cable transitions. */
    let netSub = null;
    try {
      netSub = Network.addNetworkStateListener?.((state) => {
        if (state?.isConnected) reconnectIfStale();
      });
    } catch {
      /* Older native builds may not expose the listener; the online and
         AppState paths above still cover the common cases. */
    }
    return () => {
      appSub.remove();
      netSub?.remove?.();
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('online', onOnline);
      }
    };
  }, []);

  const bpmRef = useRef(bpm);
  useEffect(() => {
    bpmRef.current = bpm;
  }, [bpm]);

  /* Streams MIDI clock (24 ppqn) + transport to the bridge while running. */
  useEffect(() => {
    if (!clockRunning) return undefined;
    const startedAt = Date.now();
    let sent = 0;
    let lastFrame = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const beatMs = 60000 / bpmRef.current;
      const pulseMs = beatMs / 24;
      const want = Math.floor((now - startedAt) / pulseMs);
      const socket = ws.current;
      if (socket?.readyState === WebSocket.OPEN) {
        let burst = Math.min(want - sent, 48); // cap bursts after a stall
        while (burst > 0) {
          socket.send(JSON.stringify({ type: 'clock' }));
          burst -= 1;
        }
      }
      sent = want;
      if (now - lastFrame > 80) {
        lastFrame = now;
        setClockAngle((((now - startedAt) % beatMs) / beatMs) * 360);
      }
    }, 40);
    return () => clearInterval(timer);
  }, [clockRunning]);

  const toggleClock = useCallback(() => {
    setClockRunning((running) => {
      const next = !running;
      if (ws.current?.readyState === WebSocket.OPEN) {
        ws.current.send(JSON.stringify({ type: next ? 'start' : 'stop' }));
      }
      return next;
    });
  }, []);

  const toggleMetronome = useCallback(() => {
    setMetronomeOn((on) => {
      const next = !on;
      sendMessage('metronome', 0, next ? 1 : 0);
      return next;
    });
  }, [sendMessage]);

  const tapTimesRef = useRef([]);
  const handleTapTempo = useCallback(() => {
    const now = Date.now();
    const recent = tapTimesRef.current.filter((t) => now - t < 2400);
    recent.push(now);
    tapTimesRef.current = recent.slice(-5);
    const taps = tapTimesRef.current;
    if (taps.length >= 2) {
      const gaps = taps.slice(1).map((t, i) => t - taps[i]);
      const avg = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
      const next = Math.max(40, Math.min(240, 60000 / avg));
      const rounded = Math.round(next * 10) / 10;
      setBpm(rounded);
      sendMessage('tempo', 0, rounded);
    }
  }, [sendMessage]);

  const selectMixerTrack = selectTrack;

  const setConnectionTypePref = useCallback(async (type) => {
    if (!type || type === connectionTypeRef.current) return;
    connectionTypeRef.current = type;
    setConnectionType(type);
    // Tear down and re-race with the new path, like iOS.
    attemptGenRef.current += 1;
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const socket = ws.current;
    ws.current = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* noop */
      }
    }
    setConnected(false);
    setMidiAvailable(null);
    setLatency(null);
    const candidates = await buildCandidates();
    hostCandidatesRef.current = candidates;
    setHostCandidates(candidates);
    if (autoConnectRef.current) {
      connectWebSocketRef.current?.();
    }
  }, [buildCandidates]);

  const connectBridge = useCallback(async () => {
    autoConnectRef.current = true;
    setAutoConnect(true);
    const address = serverAddressInput.trim();
    if (address) {
      serverAddressInputRef.current = address;
      setServerAddressInput(address);
      setServerIp(address);
      try {
        await AsyncStorage.setItem(STORAGE_KEY, address);
      } catch {
        /* noop */
      }
    }
    const candidates = await buildCandidates();
    hostCandidatesRef.current = candidates;
    setHostCandidates(candidates);
    connectWebSocketRef.current?.();
  }, [buildCandidates, serverAddressInput]);

  const disconnectBridge = useCallback(() => {
    autoConnectRef.current = false;
    setAutoConnect(false);
    attemptGenRef.current += 1;
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const socket = ws.current;
    ws.current = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* already gone */
      }
    }
    setConnected(false);
    setMidiAvailable(false);
    setMidiOutput('');
    setMidiInput('');
    setMidiError('');
    setAvailableMidiOutputs([]);
    setLatency(null);
  }, []);

  const selectMidiOutput = useCallback((name) => {
    sendRaw({ type: 'select_output', name });
  }, [sendRaw]);

  /* ------------------------------------------------------------------ */
  /*  Mixer panel                                                       */
  /* ------------------------------------------------------------------ */
  const clipsSupported = dawCapabilities?.clips === true || daw === 'ableton';
  const mixerPanel = mixerOpen ? (
    <View
      style={
        mixerMaximized ? [styles.mixer, styles.mixerMax] : styles.mixerInline
      }
    >
      <View style={styles.mixerHeader}>
        <Text style={styles.mixerTitle}>MIXER</Text>
        <Text style={styles.mixerSub}>
          {trackCount} CH · TAP CH TO SELECT
        </Text>
        <View style={styles.mixerSpacer} />
        <TouchableOpacity
          style={[styles.mixerBtn, { borderColor: `${C.cyan}66` }]}
          onPress={() => setClipsOpen(true)}
        >
          <Text style={[styles.mixerBtnText, { color: C.cyan }]}>
            {clipsSupported ? 'CLIPS' : 'TRACK'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.mixerBtn, { borderColor: `${C.amber}66` }]}
          onPress={() => setBanksOpen(true)}
        >
          <Text style={[styles.mixerBtnText, { color: C.amber }]}>BANKS</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.mixerBtn}
          onPress={() => setMixerMaximized((v) => !v)}
        >
          <Text style={styles.mixerBtnText}>
            {mixerMaximized ? 'MINIMIZE' : 'MAXIMIZE'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.mixerClose}
          onPress={() => {
            setMixerOpen(false);
            setMixerMaximized(false);
          }}
        >
          <Text style={styles.mixerCloseText}>×</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        horizontal
        style={styles.mixerStrips}
        contentContainerStyle={styles.mixerStripsContent}
        showsHorizontalScrollIndicator={false}
      >
        {noTracks ? (
          <View style={styles.mixerWaiting}>
            <Text style={styles.mixerWaitingTitle}>
              WAITING FOR {String(dawName || 'DAW').toUpperCase()}
            </Text>
            <Text style={styles.mixerWaitingText}>
              No track data yet — make sure the {dawName} companion script or
              adapter is installed and running on the desktop bridge.
            </Text>
          </View>
        ) : (
          MIXER_CHANNELS.slice(0, trackCount).map((ch, i) => (
            <React.Fragment key={`${ch.name}-${i}`}>
              {i > 0 && <View style={styles.vSep} />}
              <ChannelStrip
                name={trackNames[i] || ch.name}
                color={ch.color}
                volume={mixerVolumes[i] ?? 100}
                pan={mixerPans[i] ?? 64}
                db={mixerDbs[i] || null}
                meter={trackMeters[i] || [0, 0]}
                channelType={trackChannelTypes[i] || ''}
                onVolume={(v) => handleMixerVolume(i, v)}
                onPan={(v) => handleMixerPan(i, v)}
                onSelect={() => selectMixerTrack(i)}
                selected={activeVoice === i}
                faderHeight={mixerMaximized ? mixerFullFader : mixerInlineFader}
                knobSize={40}
              />
            </React.Fragment>
          ))
        )}
      </ScrollView>
    </View>
  ) : null;

  const connectionSubtitle = (() => {
    const parts = [];
    if (midiAvailable === true) parts.push(midiOutput || 'MIDI Ready');
    else if (midiAvailable === false) parts.push(midiError || 'MIDI Unavailable');
    else parts.push(connected ? 'Checking MIDI…' : 'MIDI Bridge');
    if (midiInput) parts.push(midiInput);
    return parts.join(' · ');
  })();

  const releaseLabel = (() => {
    if (releaseCheck.state === 'checking') return 'checking…';
    if (releaseCheck.state === 'upToDate') return 'latest ✓';
    if (releaseCheck.state === 'newer') return `update v${releaseCheck.tag} ↗`;
    if (releaseCheck.state === 'failed') return 'check failed';
    return '';
  })();

  const masterSlot = FADER_SLOTS.find((s) => s.index === 5) || FADER_SLOTS[FADER_SLOTS.length - 1];
  const masterVolume = mainFxVolumes[5] ?? INITIAL_FADER_VALUES[5] ?? 100;
  const masterDbText = mainFxDbs[5] || null;

  return (
    <ThemeContext.Provider value={{ C, styles }}>
      <StatusBar
        translucent
        backgroundColor={C.bg}
        barStyle={darkMode ? 'light-content' : 'dark-content'}
      />
      <View style={styles.container}>
        <View
          style={[
            styles.chassis,
            {
              marginTop: insets.top + 3,
              marginBottom: insets.bottom + 6,
              marginLeft: insets.left + 12,
              marginRight: insets.right + 12,
            },
          ]}
        >
          {/* ---------------- Header ---------------- */}
          <View style={[styles.header, { height: HEADER_H }]}>
            <TouchableOpacity
              style={[styles.settingsBtn, settingsOpen && styles.settingsBtnActive]}
              onPress={() => setSettingsOpen((v) => !v)}
              accessibilityRole="button"
              accessibilityLabel="Settings"
              accessibilityState={{ expanded: settingsOpen }}
              hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
            >
              <Text style={styles.settingsIcon}>⚙</Text>
            </TouchableOpacity>

            <View style={styles.headerCenter}>
              <View style={styles.connBlock}>
                <BluetoothGlyph color={connected ? C.blue : C.textDim} />
                <View style={styles.connTextWrap}>
                  <Text style={styles.connTitle} numberOfLines={1}>
                    {connected ? 'Bridge Connected' : 'Bridge Offline'}
                  </Text>
                  <Text style={styles.connSub} numberOfLines={1}>
                    {connectionSubtitle}
                  </Text>
                </View>
                <View
                  style={[
                    styles.connDot,
                    { backgroundColor: connected ? C.green : C.red },
                  ]}
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.infoCol}>
                <Text style={styles.infoValue}>{latency == null ? '--' : latency}</Text>
                <Text style={styles.infoLabel}>Latency ms</Text>
              </View>

              <View style={styles.divider} />

              <View style={styles.bpmBlock}>
                <TouchableOpacity
                  style={[styles.transportBtn, clockRunning && styles.transportBtnActive]}
                  onPress={toggleClock}
                  accessibilityRole="button"
                  accessibilityLabel={clockRunning ? 'Stop MIDI clock' : 'Start MIDI clock'}
                >
                  {clockRunning && (
                    <View
                      style={[
                        styles.transportHand,
                        { transform: [{ rotate: `${clockAngle}deg` }] },
                      ]}
                    >
                      <View style={styles.transportHandDot} />
                    </View>
                  )}
                  <Text
                    style={[
                      styles.transportText,
                      clockRunning && styles.transportTextActive,
                    ]}
                  >
                    {clockRunning ? '❚❚' : '▶'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.transportBtn}
                  onPress={stopTransport}
                  accessibilityRole="button"
                  accessibilityLabel="Stop transport"
                >
                  <Text style={styles.transportText}>■</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.transportBtn, recording && styles.transportBtnActive]}
                  onPress={toggleRecord}
                  accessibilityRole="button"
                  accessibilityLabel={recording ? 'Recording on' : 'Recording off'}
                >
                  <Text
                    style={[
                      styles.transportText,
                      { color: recording ? C.red : C.textGray },
                    ]}
                  >
                    ●
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.transportBtn, metronomeOn && styles.transportBtnActive]}
                  onPress={toggleMetronome}
                  accessibilityRole="button"
                  accessibilityLabel={metronomeOn ? 'Metronome on' : 'Metronome off'}
                >
                  <Text
                    style={[
                      styles.transportText,
                      metronomeOn && styles.transportTextActive,
                    ]}
                  >
                    ♩
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.bpmTap}
                  onPress={handleTapTempo}
                  accessibilityRole="button"
                  accessibilityLabel="Tap tempo"
                >
                  <Text style={styles.bpmText}>{bpm.toFixed(1)} BPM</Text>
                  <Text style={styles.bpmHint}>TAP</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.divider} />

              <View style={styles.batteryBlock}>
                <Text style={styles.batteryPct}>
                  {batteryLevel == null ? '--' : `${Math.round(batteryLevel * 100)}%`}
                </Text>
                {batteryCharging && <Text style={styles.batteryCharge}>⚡</Text>}
                <View style={styles.batteryBody}>
                  <View
                    style={[
                      styles.batteryFill,
                      {
                        width: `${Math.round(
                          Math.min(1, Math.max(0, batteryLevel ?? 0)) * 100
                        )}%`,
                        backgroundColor: batteryCharging
                          ? C.green
                          : batteryLevel != null && batteryLevel < 0.2
                            ? C.red
                            : C.blue,
                      },
                    ]}
                  />
                </View>
                <View style={styles.batteryNub} />
              </View>
            </View>

            <TouchableOpacity
              style={[styles.mixerOpenBtn, mixerOpen && styles.mixerOpenBtnActive]}
              onPress={() => setMixerOpen((v) => !v)}
            >
              <Text style={[styles.mixerOpenText, mixerOpen && styles.mixerOpenTextActive]}>
                MIXER
              </Text>
            </TouchableOpacity>
          </View>

          {/* ---------------- Main display: selected voice ---------------- */}
          <View style={[styles.display, { height: DISPLAY_H }]}>
            <View style={[styles.displayBadge, { borderColor: `${selVoice.color}99` }]}>
              <Text style={[styles.displayBadgeTitle, { color: selVoice.color }]}>
                CHANNEL
              </Text>
              <Text
                style={[styles.displayBadgeName, { color: selVoice.color }]}
                numberOfLines={1}
              >
                {noTracks
                  ? String(dawName || 'DAW').toUpperCase()
                  : trackNames[activeVoice] || `CH ${activeVoice + 1}`}
              </Text>
              <Text
                style={[styles.displayBadgeSub, { color: selVoice.color }]}
                numberOfLines={1}
              >
                {noTracks
                  ? `WAITING FOR ${String(dawName || 'DAW').toUpperCase()}`
                  : `TRACK ${activeVoice + 1} OF ${trackCount}`}
              </Text>
            </View>

            <View style={styles.displayFields}>
              <View style={styles.displayField}>
                <Text style={styles.displayFieldLabel}>VOLUME</Text>
                <Text style={[styles.displayFieldValue, { color: selVoice.color }]}>
                  {noTracks ? '—' : selDbText}
                </Text>
              </View>
              <View style={styles.displayDivider} />
              <View style={styles.displayField}>
                <Text style={styles.displayFieldLabel}>PAN</Text>
                <Text style={[styles.displayFieldValue, { color: selVoice.color }]}>
                  {selPanLabel}
                </Text>
              </View>
              <View style={styles.displayDivider} />
              <View style={styles.displayField}>
                <Text style={styles.displayFieldLabel}>MIDI CH</Text>
                <Text style={styles.displayFieldValue}>
                  {midiChannelForTrack(activeVoice) + 1}
                </Text>
              </View>
              <View style={styles.displayDivider} />
              <View style={styles.displayField}>
                <Text style={styles.displayFieldLabel}>CC</Text>
                <Text style={styles.displayFieldValue}>7 / 10</Text>
              </View>
            </View>

            <View style={styles.displayMeter}>
              <View
                style={[
                  styles.displayMeterFill,
                  { height: `${selVolPct}%`, backgroundColor: selVoice.color },
                ]}
              />
            </View>
          </View>

          {/* ---------------- Controls ---------------- */}
          <View style={[styles.controlsRow, { height: CONTROLS_H }]}>
            {(mixerOpen || mixerMaximized) && (
              <View style={[styles.effectsPanel, { maxWidth: Math.min(176, SW * 0.22) }]}>
                <Text style={styles.sectionLabel}>MASTER</Text>
                <Text style={styles.effectsSubLabel}>
                  {daw === 'ableton' ? 'LIVE MAIN' : 'MAIN'}
                </Text>
                <View style={styles.fadersRow}>
                  <LogicFader
                    value={masterVolume}
                    onValueChange={(val) => handleFaderChange(5, val)}
                    trackHeight={TRACK_H}
                    label={masterSlot.label}
                    color={masterSlot.color}
                    db
                    dbText={masterDbText}
                  />
                </View>
              </View>
            )}
            {!mixerOpen && !mixerMaximized && <View style={{ flex: 1 }} />}

            {mixerOpen && !mixerMaximized && mixerPanel}
          </View>

          {mixerMaximized && mixerPanel}

          {/* ---------------- Settings ---------------- */}
          {settingsOpen && (
            <View style={styles.settingsOverlay}>
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={() => setSettingsOpen(false)}
              />
              <View style={styles.settingsCard}>
                <View style={styles.settingsHeader}>
                  <Text style={styles.settingsTitle}>SETTINGS</Text>
                  <TouchableOpacity
                    style={styles.mixerClose}
                    onPress={() => setSettingsOpen(false)}
                  >
                    <Text style={styles.mixerCloseText}>×</Text>
                  </TouchableOpacity>
                </View>

                <ScrollView
                  style={styles.settingsScroll}
                  contentContainerStyle={styles.settingsScrollContent}
                  showsVerticalScrollIndicator
                  persistentScrollbar={Platform.OS === 'android'}
                >
                  <Text style={styles.settingsLabel}>SERVER ADDRESS</Text>
                  <TextInput
                    style={styles.settingsInput}
                    value={serverAddressInput}
                    onChangeText={setServerAddressInput}
                    placeholder={DEFAULT_SERVER_HOST}
                    placeholderTextColor={C.textDim}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <Text style={styles.settingsAutoHint}>
                    AUTO — over Wi-Fi the app sweeps this phone’s network; with
                    a USB cable it probes tether ranges. Type an address only
                    for special setups.
                  </Text>

                  <Text style={styles.settingsLabel}>THIS PHONE</Text>
                  <Text style={styles.settingsPort}>{localIp || 'unknown'}</Text>
                  {scanNote ? (
                    <Text style={styles.settingsAutoHint}>{scanNote}</Text>
                  ) : null}

                  <Text style={styles.settingsLabel}>PORT</Text>
                  <Text style={styles.settingsPort}>{SERVER_PORT}</Text>

                  <Text style={styles.settingsLabel}>APPEARANCE</Text>
                  <View style={styles.segmentRow}>
                    {['System', 'Light', 'Dark'].map((mode) => {
                      const active = appearanceMode === mode;
                      return (
                        <TouchableOpacity
                          key={mode}
                          style={[styles.segmentBtn, active && styles.segmentBtnActive]}
                          onPress={() => setAppearanceMode(mode)}
                        >
                          <Text
                            style={[
                              styles.segmentText,
                              active && styles.segmentTextActive,
                            ]}
                          >
                            {mode.toUpperCase()}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <Text style={styles.settingsLabel}>DAW</Text>
                  <TouchableOpacity
                    style={styles.dawSelectRow}
                    onPress={() => setDawPickerManual(true)}
                  >
                    <View
                      style={[
                        styles.outputDot,
                        { backgroundColor: dawColor(daw) },
                      ]}
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.outputRowTextActive}>{dawName}</Text>
                      <Text style={styles.updateHint} numberOfLines={1}>
                        {connected
                          ? 'Tap to switch workstation'
                          : 'Connect to choose a workstation'}
                      </Text>
                    </View>
                    <Text style={styles.updateBadge}>CHANGE</Text>
                  </TouchableOpacity>

                  <Text style={styles.settingsLabel}>FOLLOW SELECTION</Text>
                  <View style={styles.switchRow}>
                    <Text style={styles.switchLabel}>Selection follows DAW</Text>
                    <Switch
                      value={followSelection}
                      onValueChange={setFollowSelection}
                      trackColor={{ false: C.surfaceEdge, true: `${C.cyan}66` }}
                      thumbColor={followSelection ? C.cyan : C.textDim}
                    />
                  </View>

                  <Text style={styles.settingsLabel}>CONNECTION</Text>
                  <View style={styles.segmentWrap}>
                    {['Auto', 'Cable / USB', 'Wi-Fi / Hotspot', 'Manual'].map((mode) => {
                      const active = connectionType === mode;
                      return (
                        <TouchableOpacity
                          key={mode}
                          style={[styles.segmentBtn, active && styles.segmentBtnActive]}
                          onPress={() => setConnectionTypePref(mode)}
                        >
                          <Text
                            style={[
                              styles.segmentText,
                              active && styles.segmentTextActive,
                            ]}
                            numberOfLines={1}
                          >
                            {mode}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                  <Text style={styles.settingsAutoHint}>
                    {connectionType === 'Cable / USB'
                      ? 'USB tether addresses only.'
                      : connectionType === 'Wi-Fi / Hotspot'
                        ? 'Wi-Fi, hotspot and mDNS only.'
                        : connectionType === 'Manual'
                          ? 'Uses only the typed server address.'
                          : 'Tries USB, Wi-Fi and mDNS paths automatically.'}
                  </Text>

                  <Text style={styles.settingsLabel}>STATUS</Text>
                  <View style={styles.settingsStatusRow}>
                    <View
                      style={[
                        styles.connDot,
                        { backgroundColor: connected ? C.green : C.red },
                      ]}
                    />
                    <Text style={styles.settingsStatusText}>
                      {connected
                        ? midiAvailable === true
                          ? 'Bridge and MIDI output connected'
                          : midiAvailable === false
                            ? 'Bridge connected, MIDI output unavailable'
                            : 'Bridge connected, checking MIDI output'
                        : 'Bridge disconnected'}
                    </Text>
                  </View>
                  <Text style={styles.settingsPortDetails}>
                    {connected
                      ? midiAvailable
                        ? `Connected via ${serverIp} to MIDI output "${midiOutput}".`
                        : midiError ||
                          `MIDI output "${midiOutput || 'AbletonBridge'}" is unavailable.`
                      : autoConnect
                        ? `Auto-connecting (tried: ${hostCandidates.join(', ')})…`
                        : 'Disconnected. Press CONNECT to search again.'}
                  </Text>

                  <Text style={styles.settingsLabel}>MIDI OUTPUT</Text>
                  {availableMidiOutputs.length > 0 ? (
                    <View style={styles.outputList}>
                      {availableMidiOutputs.map((name) => {
                        const isSelected = name === midiOutput;
                        return (
                          <TouchableOpacity
                            key={name}
                            style={[styles.outputRow, isSelected && styles.outputRowActive]}
                            onPress={() => selectMidiOutput(name)}
                          >
                            <View
                              style={[styles.outputDot, isSelected && styles.outputDotActive]}
                            />
                            <Text
                              style={[
                                styles.outputRowText,
                                isSelected && styles.outputRowTextActive,
                              ]}
                              numberOfLines={1}
                            >
                              {name}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  ) : (
                    <Text style={styles.settingsPortDetails}>
                      {connected
                        ? 'No workstation MIDI outputs are currently detected.'
                        : 'Outputs appear here once the bridge is connected.'}
                    </Text>
                  )}

                  <Text style={styles.settingsLabel}>ABOUT</Text>
                  <TouchableOpacity style={styles.updateRow} onPress={openReleases}>
                    <View style={styles.updateTextWrap}>
                      <Text style={styles.updateTitle}>Download latest version</Text>
                      <Text style={styles.updateHint} numberOfLines={1}>
                        github.com/brownjh18/MIDI-Controller
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end' }}>
                      <Text style={styles.updateBadge}>v{APP_VERSION}</Text>
                      {releaseLabel ? (
                        <Text
                          style={[
                            styles.updateHint,
                            {
                              color:
                                releaseCheck.state === 'newer'
                                  ? C.blue
                                  : releaseCheck.state === 'upToDate'
                                    ? C.green
                                    : C.textDim,
                            },
                          ]}
                        >
                          {releaseLabel}
                        </Text>
                      ) : null}
                      {scriptBuild ? (
                        <Text style={styles.updateHint}>live {scriptBuild}</Text>
                      ) : null}
                    </View>
                  </TouchableOpacity>
                </ScrollView>

                <View style={styles.settingsActions}>
                  {connected ? (
                    <TouchableOpacity
                      style={styles.settingsDanger}
                      onPress={disconnectBridge}
                    >
                      <Text style={styles.settingsDangerText}>DISCONNECT</Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      style={styles.settingsPrimary}
                      onPress={connectBridge}
                    >
                      <Text style={styles.settingsPrimaryText}>CONNECT</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    style={styles.settingsSecondary}
                    onPress={() => setSettingsOpen(false)}
                  >
                    <Text style={styles.settingsSecondaryText}>CLOSE</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>
          )}

          {/* ---------------- Overlays ---------------- */}
          <Modal
            visible={clipsOpen}
            transparent
            animationType="fade"
            onRequestClose={() => setClipsOpen(false)}
            supportedOrientations={['landscape']}
          >
            <View style={styles.overlay}>
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={() => setClipsOpen(false)}
              />
              <TrackDetail
                C={C}
                daw={daw}
                dawName={dawName}
                capabilities={dawCapabilities}
                trackCount={trackCount}
                channel={activeVoice}
                trackName={trackNames[activeVoice] || `CH ${activeVoice + 1}`}
                channelColor={selVoice.color}
                volume={selVolume}
                db={selDbText}
                armed={trackArmed[activeVoice] === true}
                meter={trackMeters[activeVoice] || [0, 0]}
                slots={trackSlots[activeVoice] || []}
                devices={trackDeviceChains[activeVoice] || []}
                inserts={trackInserts[activeVoice] || []}
                sends={trackSends[activeVoice] || []}
                deviceParams={trackDeviceParams}
                deviceParamsTrack={trackDeviceParamsTrack}
                onClose={() => setClipsOpen(false)}
                onStep={(dir) => selectMixerTrack(activeVoice + dir)}
                onVolume={(v) => handleMixerVolume(activeVoice, v)}
                onClip={sendClip}
                onRequestDevice={requestDevice}
                onDeviceParam={setDeviceParam}
              />
            </View>
          </Modal>

          <Modal
            visible={banksOpen}
            transparent
            animationType="fade"
            onRequestClose={() => setBanksOpen(false)}
            supportedOrientations={['landscape']}
          >
            <View style={styles.overlay}>
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={() => setBanksOpen(false)}
              />
              <BankPanel
                C={C}
                daw={daw}
                dawName={dawName}
                banks={banks}
                activeId={activeBankId}
                onClose={() => setBanksOpen(false)}
                onRecall={recallBank}
                onSave={saveBank}
                onReset={resetBank}
                onDelete={deleteBank}
                onRename={renameBank}
              />
            </View>
          </Modal>

          <Modal
            visible={dawPickerOpen}
            transparent
            animationType="fade"
            onRequestClose={dismissDawPicker}
            supportedOrientations={['landscape']}
          >
            <View style={styles.overlay}>
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={dismissDawPicker}
              />
              <DawPicker
                C={C}
                daws={availableDaws}
                daw={daw}
                connected={connected}
                onSelect={selectDaw}
                onClose={dismissDawPicker}
              />
            </View>
          </Modal>

          {portraitLocked && (
            <View style={styles.rotateOverlay}>
              <Text style={styles.rotateIcon}>↻</Text>
              <Text style={styles.rotateTitle}>ROTATE TO LANDSCAPE</Text>
              <Text style={styles.rotateHint}>
                The controller runs in landscape only.
              </Text>
            </View>
          )}
        </View>
      </View>
    </ThemeContext.Provider>
  );
}

const makeStyles = (C) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: C.bg,
  },
  chassis: {
    flex: 1,
    backgroundColor: C.chassis,
    borderWidth: 1,
    borderColor: C.chassisEdge,
    borderRadius: 20,
    padding: 8,
    shadowColor: C.shadow,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.7,
    shadowRadius: 20,
    elevation: 14,
    overflow: 'hidden',
  },

  /* ----- Glyphs ----- */
  glyphStem: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 2,
  },
  glyphDiag: {
    position: 'absolute',
    borderRadius: 2,
  },

  /* ----- Header ----- */
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: C.inset,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.panelEdge,
    paddingHorizontal: 12,
    marginBottom: 8,
  },
  settingsBtn: {
    /* Icon-only: the 30x30 gear frees ~60pt for the metronome/transport
       cluster compared with the old gear + "Settings" label. hitSlop keeps
       the touch target comfortable without spending header width. */
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    backgroundColor: C.surface,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4,
  },
  settingsIcon: {
    color: C.textGray,
    fontSize: 16,
    lineHeight: 18,
    marginTop: -1,
  },
  headerCenter: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  connBlock: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  connTextWrap: {
    marginLeft: 8,
    marginRight: 8,
  },
  connTitle: {
    color: C.textWhite,
    fontSize: 14,
    fontWeight: '700',
  },
  connSub: {
    color: C.textDim,
    fontSize: 10,
  },
  connDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  divider: {
    width: 1,
    height: 26,
    backgroundColor: C.panelEdge,
  },
  infoCol: {
    alignItems: 'center',
    minWidth: 50,
  },
  infoValue: {
    color: C.textWhite,
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  infoLabel: {
    color: C.textDim,
    fontSize: 9,
    marginTop: 1,
  },
  bpmBlock: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  transportBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    backgroundColor: C.surface,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
    overflow: 'hidden',
  },
  transportBtnActive: {
    borderColor: C.green,
    backgroundColor: `${C.green}1A`,
  },
  transportText: {
    color: C.textGray,
    fontSize: 9,
    lineHeight: 11,
    fontWeight: '700',
  },
  transportTextActive: {
    color: C.green,
  },
  transportHand: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
  },
  transportHandDot: {
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: C.green,
    marginTop: 1,
  },
  bpmTap: {
    alignItems: 'flex-start',
  },
  bpmText: {
    color: C.textWhite,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  bpmHint: {
    color: C.textDim,
    fontSize: 8,
    fontWeight: '700',
    letterSpacing: 1,
  },
  batteryBlock: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  batteryPct: {
    color: C.textWhite,
    fontSize: 13,
    fontWeight: '700',
    marginRight: 7,
  },
  batteryCharge: {
    color: C.green,
    fontSize: 11,
    marginRight: 6,
  },
  batteryBody: {
    width: 36,
    height: 16,
    borderRadius: 4,
    borderWidth: 2,
    borderColor: C.textGray,
    padding: 2,
    justifyContent: 'center',
  },
  batteryFill: {
    height: '100%',
    borderRadius: 2,
    backgroundColor: C.green,
  },
  batteryNub: {
    width: 3,
    height: 7,
    borderRadius: 2,
    backgroundColor: C.textGray,
    marginLeft: 2,
  },

  /* ----- Layout ----- */
  controlsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  effectsPanel: {
    flex: 1,
    backgroundColor: C.panel,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.panelEdge,
    padding: 10,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },

  sectionLabel: {
    color: C.textDim,
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1,
    marginBottom: 6,
    textAlign: 'center',
  },

  /* ----- Physical knob face ----- */
  knobWell: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.panelEdge,
  },
  knobFace: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.knobBody,
    shadowOffset: { width: 0, height: 3 },
    shadowRadius: 5,
    elevation: 6,
  },
  knobKnurlWrap: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
  },
  knobKnurl: {
    borderRadius: 2,
    backgroundColor: `${C.textDim}33`,
  },
  knobGloss: {
    position: 'absolute',
    backgroundColor: `${C.textDim}1F`,
  },
  knobPointerWrap: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  knobPointerLine: {
    borderRadius: 3,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.9,
    shadowRadius: 4,
    elevation: 4,
  },
  knobHub: {
    position: 'absolute',
    backgroundColor: C.knobHub,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
  },
  knobTickWrap: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
  },
  knobTick: {
    width: 2,
    height: 4,
    borderRadius: 1,
    marginTop: 1,
  },
  trackFill: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
  },
  capWrap: {
    position: 'absolute',
    left: -8,
    right: -8,
  },
  cap: {
    flex: 1,
    borderRadius: 9,
    backgroundColor: C.faderCap,
    borderWidth: 2,
    borderColor: C.faderCapEdge,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.8,
    shadowRadius: 5,
    elevation: 5,
  },
  capInner: {
    position: 'absolute',
    left: 4,
    right: 4,
    top: 4,
    bottom: 4,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: C.chassisEdge,
  },
  capLine: {
    position: 'absolute',
    left: 7,
    right: 7,
    top: '50%',
    height: 1,
    backgroundColor: `${C.textDim}44`,
  },

  /* ----- Faders ----- */
  effectsSubLabel: {
    color: C.textDim,
    fontSize: 8,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginTop: -3,
    marginBottom: 4,
  },
  fadersRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
  },
  faderCol: {
    flex: 1,
    alignItems: 'center',
  },
  faderTrack: {
    width: 44,
    borderRadius: 14,
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.panelEdge,
    overflow: 'hidden',
    position: 'relative',
  },
  pctBox: {
    marginTop: 6,
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 5,
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.panelEdge,
  },
  pctText: {
    color: C.textGray,
    fontSize: 9,
    fontWeight: '700',
  },

  /* ----- Glossy fill highlight (faders / wheels / strip faders) ----- */
  trackGloss: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 5,
    backgroundColor: `${C.textDim}33`,
  },

  /* ----- Mixer pan knob well ----- */
  knobOuter: {
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.panelEdge,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* ----- Mixer open button (header) ----- */
  mixerOpenBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    marginLeft: 10,
  },
  mixerOpenBtnActive: {
    borderColor: `${C.blue}99`,
    backgroundColor: `${C.blue}22`,
  },
  mixerOpenText: {
    color: C.textGray,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.5,
  },
  mixerOpenTextActive: {
    color: C.blue,
  },

  /* ----- Landscape guard ----- */
  rotateOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: C.bg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    zIndex: 90,
    elevation: 90,
  },
  rotateIcon: {
    fontSize: 64,
    color: C.blue,
    marginBottom: 18,
  },
  rotateTitle: {
    color: C.textWhite,
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: 4,
    textAlign: 'center',
  },
  rotateHint: {
    color: C.textDim,
    fontSize: 13,
    marginTop: 10,
    textAlign: 'center',
  },

  /* ----- Mixer sheet ----- */
  mixer: {
    position: 'absolute',
    left: 0,
    right: 0,
    backgroundColor: C.popover,
    borderColor: C.panelEdge,
    paddingHorizontal: 10,
    paddingVertical: 8,
    zIndex: 30,
    elevation: 30,
  },
  mixerInline: {
    flex: 1,
    /* Keeps at least one strip visible; the rest scrolls horizontally. */
    minWidth: 76,
    borderWidth: 1,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: C.popover,
    borderColor: C.panelEdge,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  mixerMax: {
    top: 0,
    bottom: 0,
    borderWidth: 1,
    borderRadius: 16,
    overflow: 'hidden',
  },
  mixerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  mixerTitle: {
    color: C.textWhite,
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 2,
  },

  /* ----- Pad Grid ----- */
  padGridContainer: {
    flex: 1,
    minWidth: 200,
    padding: 8,
  },
  padGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
  },
  mixerSub: {
    color: C.textDim,
    fontSize: 9,
    marginLeft: 8,
    letterSpacing: 0.5,
    flexShrink: 1,
  },
  mixerSpacer: {
    flex: 1,
  },
  mixerBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: `${C.blue}66`,
    marginRight: 6,
  },
  mixerBtnText: {
    color: C.blue,
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1,
  },
  mixerClose: {
    width: 24,
    height: 24,
    borderRadius: 7,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mixerCloseText: {
    color: C.textGray,
    fontSize: 12,
    fontWeight: '800',
  },
  mixerStrips: {
    flex: 1,
  },
  mixerStripsContent: {
    /* At least one viewport wide so strips spread evenly when they fit, and
       wider (scrollable) when their min widths exceed the sheet. */
    minWidth: '100%',
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'flex-start',
    gap: 4,
  },
  mixerWaiting: {
    flex: 1,
    minWidth: 220,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    gap: 6,
  },
  mixerWaitingTitle: {
    color: C.blue,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 1,
  },
  mixerWaitingText: {
    color: C.textGray,
    fontSize: 11,
    textAlign: 'center',
  },
  stripCol: {
    flex: 1,
    minWidth: 96,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'transparent',
    borderRadius: 8,
    paddingHorizontal: 2,
  },
  stripNameBtn: {
    alignSelf: 'stretch',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: C.panelEdge,
    borderRadius: 5,
    paddingVertical: 0,
    marginBottom: 4,
  },
  stripName: {
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 1,
  },
  stripVoice: {
    fontSize: 7,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 2,
  },
  stripPan: {
    color: C.textDim,
    fontSize: 9,
    fontWeight: '700',
    marginVertical: 3,
  },
  stripTrack: {
    width: 44,
    borderRadius: 14,
    backgroundColor: C.inset,
    borderWidth: 1,
    overflow: 'hidden',
    position: 'relative',
    marginTop: 4,
  },
  stripCap: {
    borderRadius: 8,
  },
  stripPct: {
    marginTop: 5,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: C.inset,
    borderWidth: 1,
  },
  stripPctText: {
    fontSize: 9,
    fontWeight: '800',
  },

  /* ----- Separation line between faders / channel strips ----- */
  vSep: {
    width: 1,
    alignSelf: 'stretch',
    backgroundColor: C.panelEdge,
    marginHorizontal: 2,
  },

  /* ----- Main display (selected voice settings) ----- */
  display: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: C.display,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: C.panelEdge,
    paddingHorizontal: 8,
    gap: 8,
  },
  displayBadge: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
    alignItems: 'center',
    minWidth: 96,
  },
  displayBadgeTitle: {
    fontSize: 7,
    fontWeight: '800',
    letterSpacing: 1,
  },
  displayBadgeName: {
    fontSize: 14,
    fontWeight: '800',
    letterSpacing: 1,
  },
  displayBadgeSub: {
    fontSize: 8,
    fontWeight: '800',
    letterSpacing: 2,
  },
  displayFields: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  displayField: {
    alignItems: 'center',
    minWidth: 56,
  },
  displayFieldLabel: {
    color: C.textDim,
    fontSize: 7,
    fontWeight: '700',
    letterSpacing: 1,
  },
  displayFieldValue: {
    color: C.textWhite,
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  displayDivider: {
    width: 1,
    height: 22,
    backgroundColor: C.panelEdge,
  },
  displayMeter: {
    width: 8,
    height: '70%',
    backgroundColor: C.inset,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: C.panelEdge,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  displayMeterFill: {
    width: '100%',
    borderRadius: 3,
  },

  /* ----- Settings overlay ----- */
  settingsBtnActive: {
    borderColor: `${C.blue}99`,
    backgroundColor: `${C.blue}1a`,
  },
  settingsOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: C.dim,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 40,
    elevation: 40,
  },
  settingsCard: {
    width: '88%',
    maxWidth: 560,
    height: '88%',
    maxHeight: 620,
    backgroundColor: C.popover,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.panelEdge,
    padding: 14,
  },
  settingsScroll: {
    flex: 1,
  },
  settingsScrollContent: {
    paddingRight: 2,
  },
  updateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    backgroundColor: C.inset,
  },
  updateTextWrap: {
    flex: 1,
  },
  updateTitle: {
    color: C.textWhite,
    fontSize: 12,
    fontWeight: '700',
  },
  updateHint: {
    color: C.textDim,
    fontSize: 9,
    marginTop: 2,
  },
  updateBadge: {
    color: C.blue,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  settingsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  settingsTitle: {
    flex: 1,
    color: C.textWhite,
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 2,
  },
  settingsLabel: {
    color: C.textDim,
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1,
    marginBottom: 4,
    marginTop: 6,
  },
  settingsInput: {
    backgroundColor: C.inset,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    color: C.textWhite,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  settingsAutoHint: {
    color: C.textDim,
    fontSize: 10,
    lineHeight: 14,
    marginTop: 6,
    fontStyle: 'italic',
  },
  settingsPort: {
    color: C.textGray,
    fontSize: 12,
    fontWeight: '700',
  },
  settingsPortDetails: {
    color: C.textDim,
    fontSize: 10,
    lineHeight: 14,
    marginTop: 5,
  },
  settingsStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 10,
  },
  settingsStatusText: {
    color: C.textGray,
    fontSize: 11,
    fontWeight: '700',
  },
  outputList: {
    gap: 6,
  },
  outputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
  },
  outputRowActive: {
    borderColor: C.blue,
    backgroundColor: `${C.blue}14`,
  },
  outputDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: C.textDim,
  },
  outputDotActive: {
    borderColor: C.blue,
    backgroundColor: C.blue,
  },
  outputRowText: {
    color: C.textGray,
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  outputRowTextActive: {
    color: C.textWhite,
  },
  settingsActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 14,
  },
  settingsPrimary: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: `${C.blue}22`,
    borderWidth: 1,
    borderColor: C.blue,
  },
  settingsPrimaryText: {
    color: C.blue,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
  },
  settingsSecondary: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
  },
  settingsSecondaryText: {
    color: C.textGray,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
  },
  settingsDanger: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: `${C.red}18`,
    borderWidth: 1,
    borderColor: C.red,
  },
  settingsDangerText: {
    color: C.red,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
  },

  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: C.dim,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    zIndex: 60,
    elevation: 60,
  },
  segmentRow: {
    flexDirection: 'row',
    gap: 6,
  },
  segmentWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  segmentBtn: {
    flexGrow: 1,
    minWidth: 64,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    backgroundColor: C.inset,
    alignItems: 'center',
  },
  segmentBtnActive: {
    borderColor: `${C.blue}99`,
    backgroundColor: `${C.blue}22`,
  },
  segmentText: {
    color: C.textDim,
    fontSize: 10,
    fontWeight: '700',
  },
  segmentTextActive: {
    color: C.textWhite,
  },
  dawSelectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.panelEdge,
    backgroundColor: C.inset,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: C.surfaceEdge,
    backgroundColor: C.inset,
  },
  switchLabel: {
    color: C.textWhite,
    fontSize: 12,
    fontWeight: '700',
  },
  stripNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  stripType: {
    fontSize: 7,
    fontWeight: '800',
    paddingHorizontal: 3,
    paddingVertical: 1,
    borderRadius: 3,
    overflow: 'hidden',
  },
  stripFaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 4,
  },
  stripMeter: {
    width: 8,
    flexDirection: 'row',
    gap: 1,
    paddingBottom: 2,
  },
  stripMeterCol: {
    flex: 1,
    borderRadius: 1,
    backgroundColor: C.inset,
    borderWidth: 1,
    borderColor: C.panelEdge,
    overflow: 'hidden',
    justifyContent: 'flex-end',
  },
  stripMeterFill: {
    width: '100%',
  },
});