/* Track / clip detail overlay — per-channel transport, clip slots and the
 * mirrored device chain with adjustable parameters. */
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import Slider from '@react-native-community/slider';

import { midiChannelForTrack, volumeToDb } from './theme';

const SLOT_COUNT = 8;

export default function TrackDetail({
  C,
  daw,
  dawName,
  capabilities,
  trackCount,
  channel,
  trackName,
  channelColor,
  volume,
  db,
  armed,
  meter,
  slots,
  devices,
  inserts,
  sends,
  deviceParams,
  deviceParamsTrack,
  onClose,
  onStep,
  onVolume,
  onClip,
  onRequestDevice,
  onDeviceParam,
}) {
  const { width: SW } = useWindowDimensions();
  const styles = useMemo(() => makeStyles(C), [C]);
  const [selected, setSelected] = useState(null);
  const [insertsOpen, setInsertsOpen] = useState(true);
  const [sendsOpen, setSendsOpen] = useState(true);

  const isAbleton = String(daw || '').toLowerCase() === 'ableton';
  const clipsEnabled = capabilities?.clips === true || isAbleton;
  const canStep = trackCount > 1;
  const levels = [0, 1].map((side) => {
    const raw = Array.isArray(meter) ? meter[side] : 0;
    return Math.pow(Math.max(0, Math.min(1, Number(raw) || 0)), 0.6);
  });

  const slotState = (index) =>
    slots?.[index] || { hasClip: false, playing: false, recording: false };

  const chain = devices || [];
  const selectedChain =
    selected?.kind === 'chain' && chain[selected.slot]
      ? chain[selected.slot]
      : null;

  const focusedName = (() => {
    if (!selected) return '';
    if (selected.kind === 'insert') return inserts?.[selected.slot] || '';
    if (selected.kind === 'send') return sends?.[selected.slot] || '';
    return chain[selected.slot]?.name || '';
  })();

  const focusedParams = selectedChain
    ? selectedChain.params || []
    : deviceParams || [];
  const waiting =
    !!selected &&
    !selectedChain &&
    (deviceParamsTrack !== channel || focusedParams.length === 0);

  const renderMeter = (level, label) => (
    <View style={styles.meterRow} key={label}>
      <Text style={styles.meterLabel}>{label}</Text>
      <View style={styles.meterTrack}>
        <View
          style={[
            styles.meterFill,
            {
              width: `${Math.max(2, level * 100)}%`,
              backgroundColor:
                level > 0.92 ? C.red : level > 0.72 ? C.amber : C.green,
            },
          ]}
        />
      </View>
    </View>
  );

  const renderSlot = (index) => {
    const state = slotState(index);
    const active = state.hasClip || state.playing || state.recording;
    const color = state.recording
      ? C.red
      : state.playing
        ? C.green
        : state.hasClip
          ? C.blue
          : C.textDim;
    const status = state.recording
      ? 'REC'
      : state.playing
        ? 'PLAY'
        : state.hasClip
          ? 'CLIP'
          : 'EMPTY';
    return (
      <Pressable
        key={index}
        style={[
          styles.slot,
          active && { backgroundColor: color, borderColor: color },
        ]}
        onPress={() => {
          if (state.playing || state.recording) {
            onClip(channel, index, 'stop');
          } else if (state.hasClip) {
            onClip(channel, index, 'play');
          } else {
            onClip(channel, index, 'record');
          }
        }}
      >
        <Text
          style={[
            styles.slotNumber,
            { color: active ? C.onAccent : C.textGray },
          ]}
        >
          {index + 1}
        </Text>
        <Text
          style={[
            styles.slotStatus,
            { color: active ? `${C.onAccent}C0` : C.textDim },
          ]}
        >
          {status}
        </Text>
      </Pressable>
    );
  };

  const renderParam = (param, index) => {
    const adjustable = !!selectedChain;
    return (
      <View style={styles.paramRow} key={`${param.name}-${index}`}>
        <View style={styles.paramHeader}>
          <Text style={styles.paramName} numberOfLines={2}>
            {param.name}
          </Text>
          <Text style={[styles.paramValue, { color: channelColor }]} numberOfLines={1}>
            {param.text || `${Math.round((param.value || 0) * 100)}%`}
          </Text>
        </View>
        {adjustable ? (
          <Slider
            style={styles.paramSlider}
            minimumValue={0}
            maximumValue={1}
            step={0.001}
            value={Math.max(0, Math.min(1, Number(param.value) || 0))}
            minimumTrackTintColor={channelColor}
            maximumTrackTintColor={C.surface}
            thumbTintColor={channelColor}
            onValueChange={(value) =>
              onDeviceParam(channel, selected.slot, index, value)
            }
          />
        ) : (
          <View style={styles.paramTrack}>
            <View
              style={[
                styles.paramFill,
                {
                  width: `${Math.max(
                    2,
                    Math.min(1, Number(param.value) || 0) * 100
                  )}%`,
                  backgroundColor: channelColor,
                },
              ]}
            />
          </View>
        )}
      </View>
    );
  };

  const pickRow = (kind, slot, name) => {
    const isSelected = selected?.kind === kind && selected?.slot === slot;
    return (
      <Pressable
        key={`${kind}-${slot}`}
        style={[
          styles.pickRow,
          isSelected && {
            borderColor: channelColor,
            backgroundColor: `${channelColor}29`,
          },
        ]}
        onPress={() => {
          setSelected({ kind, slot });
          if (kind !== 'chain') onRequestDevice(kind, slot);
        }}
      >
        <Text style={styles.pickIndex}>{slot + 1}</Text>
        <Text
          style={[styles.pickName, isSelected && { color: channelColor }]}
          numberOfLines={2}
        >
          {name}
        </Text>
        <Text style={styles.pickChevron}>{isSelected ? '≡' : '›'}</Text>
      </Pressable>
    );
  };

  const devicesPanel = (
    <View style={styles.devicesPanel}>
      <View style={styles.panelHeader}>
        <Text style={styles.panelTitle}>FX · DEVICES ON THIS CHANNEL</Text>
        <Text style={[styles.panelCount, { color: channelColor }]}>
          {chain.length + (inserts?.length || 0) + (sends?.length || 0)}
        </Text>
      </View>
      <View style={styles.devicesBody}>
        <ScrollView style={styles.pickList} showsVerticalScrollIndicator>
          {chain.map((device, index) =>
            pickRow('chain', index, device.name || `Device ${index + 1}`)
          )}
          <Pressable
            style={styles.disclosure}
            onPress={() => setInsertsOpen((v) => !v)}
          >
            <Text style={styles.disclosureText}>
              {insertsOpen ? '▾' : '▸'} INSERTS
            </Text>
            <Text style={styles.disclosureCount}>
              {inserts?.length ? inserts.length : 'NONE'}
            </Text>
          </Pressable>
          {insertsOpen
            ? inserts?.length
              ? inserts.map((name, index) => pickRow('insert', index, name))
              : (
                  <Text style={styles.emptyNote}>
                    {dawName} is not reporting inserts for this channel yet.
                  </Text>
                )
            : null}
          <Pressable
            style={styles.disclosure}
            onPress={() => setSendsOpen((v) => !v)}
          >
            <Text style={styles.disclosureText}>
              {sendsOpen ? '▾' : '▸'} SENDS
            </Text>
            <Text style={styles.disclosureCount}>
              {sends?.length ? sends.length : 'NONE'}
            </Text>
          </Pressable>
          {sendsOpen
            ? sends?.length
              ? sends.map((name, index) => pickRow('send', index, name))
              : (
                  <Text style={styles.emptyNote}>
                    {dawName} is not reporting sends for this channel yet.
                  </Text>
                )
            : null}
        </ScrollView>

        <View style={styles.controlsPanel}>
          <View style={styles.panelHeader}>
            <Text style={styles.panelTitle} numberOfLines={1}>
              {selected ? `CONTROLS · ${focusedName}` : 'CONTROLS'}
            </Text>
            <Text style={[styles.panelCount, { color: channelColor }]}>
              {!selected || waiting ? '—' : focusedParams.length}
            </Text>
          </View>
          {!selected ? (
            <Text style={styles.emptyNote}>
              Tap a device, insert, or send on the left to see its controls.
            </Text>
          ) : waiting ? (
            <Text style={styles.emptyNote}>Reading {dawName} device…</Text>
          ) : focusedParams.length === 0 ? (
            <Text style={styles.emptyNote}>
              No controls reported for this device.
            </Text>
          ) : (
            <ScrollView
              style={styles.controlsScroll}
              showsVerticalScrollIndicator
            >
              {focusedParams.map(renderParam)}
            </ScrollView>
          )}
        </View>
      </View>
    </View>
  );

  return (
    <View style={styles.card}>
      <ScrollView
        contentContainerStyle={styles.cardScroll}
        showsVerticalScrollIndicator
      >
        <View style={styles.titleRow}>
          <Text style={styles.title}>
            {clipsEnabled ? 'CLIP CONTROL' : 'TRACK DETAIL'}
          </Text>
          <View style={styles.spacer} />
          <Pressable style={styles.close} onPress={onClose}>
            <Text style={styles.closeText}>×</Text>
          </Pressable>
        </View>

        <View
          style={[
            styles.body,
            { flexDirection: SW >= 760 ? 'row' : 'column' },
          ]}
        >
          <View style={styles.leftCol}>
            <View style={styles.headerRow}>
              <Pressable
                style={[styles.stepBtn, !canStep && styles.stepBtnOff]}
                disabled={!canStep}
                onPress={() => onStep(-1)}
              >
                <Text style={styles.stepText}>‹</Text>
              </Pressable>
              <View style={styles.headerCenter}>
                <Text
                  style={[styles.trackTitle, { color: channelColor }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                >
                  {trackName}
                </Text>
                <Text style={styles.trackSub} numberOfLines={1}>
                  CH {channel + 1} / {trackCount} · MIDI{' '}
                  {midiChannelForTrack(channel) + 1}
                  {armed ? ' · ARMED' : ''}
                </Text>
              </View>
              <Pressable
                style={[styles.stepBtn, !canStep && styles.stepBtnOff]}
                disabled={!canStep}
                onPress={() => onStep(1)}
              >
                <Text style={styles.stepText}>›</Text>
              </Pressable>
            </View>

            <View style={styles.volumeRow}>
              <Text style={styles.volumeLabel}>VOL</Text>
              <Slider
                style={styles.volumeSlider}
                minimumValue={0}
                maximumValue={127}
                step={1}
                value={volume}
                minimumTrackTintColor={channelColor}
                maximumTrackTintColor={C.surface}
                thumbTintColor={channelColor}
                onValueChange={(value) => onVolume(Math.round(value))}
              />
              <Text style={[styles.volumeDb, { color: channelColor }]}>
                {db || volumeToDb(volume)}
              </Text>
            </View>

            <View style={styles.meterBlock}>
              <Text style={styles.meterTitle}>OUTPUT</Text>
              <View style={styles.meterBars}>
                {renderMeter(levels[0], 'L')}
                {renderMeter(levels[1], 'R')}
              </View>
            </View>

            {clipsEnabled ? (
              <>
                <View style={styles.transportRow}>
                  <Pressable
                    style={[styles.transportBtn, { borderColor: `${C.green}73` }]}
                    onPress={() => onClip(channel, 0, 'play_track')}
                  >
                    <Text style={[styles.transportSymbol, { color: C.green }]}>▶</Text>
                    <Text style={[styles.transportLabel, { color: C.green }]}>PLAY</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.transportBtn, { borderColor: `${C.textWhite}73` }]}
                    onPress={() => onClip(channel, 0, 'stop_track')}
                  >
                    <Text style={[styles.transportSymbol, { color: C.textWhite }]}>■</Text>
                    <Text style={[styles.transportLabel, { color: C.textWhite }]}>STOP</Text>
                  </Pressable>
                </View>

                <View style={styles.slotGrid}>
                  {Array.from({ length: SLOT_COUNT }, (_, i) => renderSlot(i))}
                </View>
                <Text style={styles.slotHint}>
                  TAP A SLOT TO FIRE · TAP A PLAYING SLOT TO STOP
                </Text>
              </>
            ) : null}
          </View>

          {devicesPanel}
        </View>
      </ScrollView>
    </View>
  );
}

const makeStyles = (C) =>
  StyleSheet.create({
    card: {
      width: '96%',
      maxWidth: 860,
      height: '94%',
      maxHeight: '94%',
      backgroundColor: C.popover,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: C.panelEdge,
    },
    cardScroll: { padding: 14 },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 10,
    },
    title: {
      color: C.textWhite,
      fontSize: 11,
      fontWeight: '800',
      letterSpacing: 2,
    },
    spacer: { flex: 1 },
    close: {
      width: 24,
      height: 24,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      backgroundColor: C.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    closeText: { color: C.textGray, fontSize: 12, fontWeight: '800' },
    body: { gap: 14 },
    leftCol: { width: '100%', maxWidth: 330, gap: 10 },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    stepBtn: {
      width: 36,
      height: 36,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      backgroundColor: C.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepBtnOff: { opacity: 0.4 },
    stepText: { color: C.textWhite, fontSize: 20, fontWeight: '800' },
    headerCenter: { flex: 1, alignItems: 'center' },
    trackTitle: {
      fontSize: 14,
      fontWeight: '800',
      letterSpacing: 1,
    },
    trackSub: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '700',
      letterSpacing: 0.5,
      marginTop: 2,
    },
    volumeRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    volumeLabel: {
      color: C.textDim,
      fontSize: 9,
      fontWeight: '800',
      letterSpacing: 1,
      width: 26,
    },
    volumeSlider: { flex: 1, height: 26 },
    volumeDb: {
      minWidth: 52,
      textAlign: 'right',
      fontSize: 9,
      fontWeight: '800',
    },
    meterBlock: { gap: 4 },
    meterTitle: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '800',
      letterSpacing: 1,
    },
    meterBars: { gap: 4 },
    meterRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    meterLabel: {
      width: 8,
      color: C.textDim,
      fontSize: 7,
      fontWeight: '800',
    },
    meterTrack: {
      flex: 1,
      height: 6,
      borderRadius: 3,
      backgroundColor: C.inset,
      borderWidth: 1,
      borderColor: C.panelEdge,
      overflow: 'hidden',
    },
    meterFill: { height: '100%', borderRadius: 2 },
    transportRow: { flexDirection: 'row', gap: 8 },
    transportBtn: {
      flex: 1,
      height: 44,
      borderRadius: 9,
      borderWidth: 1,
      backgroundColor: C.panel,
      alignItems: 'center',
      justifyContent: 'center',
    },
    transportSymbol: { fontSize: 15, fontWeight: '900' },
    transportLabel: { fontSize: 8, fontWeight: '800', letterSpacing: 1 },
    slotGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    slot: {
      width: '23%',
      height: 48,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
      alignItems: 'center',
      justifyContent: 'center',
    },
    slotNumber: { fontSize: 15, fontWeight: '900' },
    slotStatus: { fontSize: 7, fontWeight: '800', letterSpacing: 1 },
    slotHint: {
      color: C.textDim,
      fontSize: 7,
      fontWeight: '700',
      letterSpacing: 0.5,
      textAlign: 'center',
    },
    devicesPanel: { flex: 1, gap: 6 },
    panelHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    panelTitle: {
      flexShrink: 1,
      color: C.textDim,
      fontSize: 8,
      fontWeight: '800',
      letterSpacing: 1,
    },
    panelCount: { fontSize: 8, fontWeight: '800' },
    devicesBody: {
      flexDirection: 'row',
      gap: 10,
      minHeight: 220,
    },
    pickList: { width: 208, maxHeight: 300 },
    pickRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 8,
      paddingVertical: 6,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
      marginBottom: 4,
    },
    pickIndex: {
      width: 14,
      color: C.textDim,
      fontSize: 9,
      fontWeight: '800',
      textAlign: 'right',
    },
    pickName: {
      flex: 1,
      color: C.textWhite,
      fontSize: 10,
      fontWeight: '600',
    },
    pickChevron: { color: C.textDim, fontSize: 11, fontWeight: '800' },
    disclosure: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 8,
      paddingVertical: 7,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
      marginTop: 4,
    },
    disclosureText: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '800',
      letterSpacing: 1,
    },
    disclosureCount: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '800',
    },
    emptyNote: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '600',
      paddingHorizontal: 8,
      paddingVertical: 7,
      lineHeight: 12,
    },
    controlsPanel: {
      flex: 1,
      minWidth: 180,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
      padding: 8,
      gap: 6,
    },
    controlsScroll: { maxHeight: 280 },
    paramRow: {
      borderRadius: 5,
      backgroundColor: C.surface,
      paddingHorizontal: 7,
      paddingVertical: 5,
      marginBottom: 5,
      gap: 2,
    },
    paramHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    paramName: {
      flex: 1,
      color: C.textWhite,
      fontSize: 9,
      fontWeight: '600',
    },
    paramValue: { fontSize: 9, fontWeight: '800' },
    paramSlider: { height: 24 },
    paramTrack: {
      height: 3,
      borderRadius: 2,
      backgroundColor: C.inset,
      overflow: 'hidden',
    },
    paramFill: { height: '100%', borderRadius: 2 },
  });

