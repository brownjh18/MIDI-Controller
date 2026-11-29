/* Workstation picker - first launch and the Settings "CHANGE" row. */
import React, { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { dawColor } from './theme';

export default function DawPicker({ C, daws, daw, connected, onSelect, onClose }) {
  const styles = useMemo(() => makeStyles(C), [C]);
  const options = Array.isArray(daws) ? daws : [];

  return (
    <View style={styles.card}>
      <View style={styles.heading}>
        <Text style={styles.title}>SELECT YOUR DAW</Text>
        <Text style={styles.subtitle}>
          Pick the workstation running on the desktop.
        </Text>
      </View>

      {options.length === 0 ? (
        <View style={styles.waiting}>
          <Text style={styles.waitingTitle}>WAITING FOR BRIDGE...</Text>
          <Text style={styles.waitingText}>
            The DAW list appears once the bridge connects.
          </Text>
        </View>
      ) : (
        <ScrollView
          style={styles.list}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator
        >
          {options.map((option) => {
            const accent = dawColor(option.id);
            const active = option.id === daw;
            return (
              <Pressable
                key={option.id}
                style={[
                  styles.row,
                  active && {
                    borderColor: `${accent}99`,
                    backgroundColor: `${accent}24`,
                  },
                ]}
                onPress={() => onSelect(option.id)}
              >
                <View style={[styles.dot, { backgroundColor: accent }]} />
                <Text
                  style={[styles.rowName, active && { color: C.textWhite }]}
                  numberOfLines={1}
                >
                  {option.name}
                </Text>
                <View style={styles.spacer} />
                {active ? (
                  <Text style={[styles.active, { color: accent }]}>ACTIVE</Text>
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <View style={styles.actions}>
        <Text style={styles.footer} numberOfLines={1}>
          {connected ? 'Tap a workstation to switch.' : 'Connect to choose.'}
        </Text>
        <Pressable style={styles.notNow} onPress={onClose}>
          <Text style={styles.notNowText}>NOT NOW</Text>
        </Pressable>
      </View>
    </View>
  );
}

const makeStyles = (C) =>
  StyleSheet.create({
    card: {
      width: '92%',
      maxWidth: 560,
      height: 520,
      maxHeight: '84%',
      backgroundColor: C.popover,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: C.panelEdge,
      paddingHorizontal: 20,
      paddingTop: 24,
      paddingBottom: 16,
    },
    heading: { alignItems: 'center', gap: 6, marginBottom: 16 },
    title: {
      color: C.textWhite,
      fontSize: 18,
      fontWeight: '700',
      letterSpacing: 1,
    },
    subtitle: { color: C.textDim, fontSize: 11 },
    waiting: {
      flex: 1,
      minHeight: 160,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    waitingTitle: {
      color: C.blue,
      fontSize: 12,
      fontWeight: '800',
      letterSpacing: 1,
    },
    waitingText: { color: C.textDim, fontSize: 10 },
    list: { flex: 1 },
    listContent: { gap: 10, paddingVertical: 2 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
    },
    dot: { width: 10, height: 10, borderRadius: 5 },
    rowName: { color: C.textGray, fontSize: 15, fontWeight: '600' },
    spacer: { flex: 1 },
    active: { fontSize: 8, fontWeight: '800', letterSpacing: 0.8 },
    actions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginTop: 14,
    },
    footer: { flex: 1, color: C.textDim, fontSize: 9 },
    notNow: {
      paddingHorizontal: 30,
      paddingVertical: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      backgroundColor: C.surface,
    },
    notNowText: {
      color: C.textDim,
      fontSize: 12,
      fontWeight: '600',
      letterSpacing: 0.6,
    },
  });
