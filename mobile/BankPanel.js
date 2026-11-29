/* Banks overlay — 5 pages of 8 one-tap rig snapshots. */
import React, { useMemo, useState } from 'react';
import {
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { PAGE_COUNT, PER_PAGE, bankName } from './banks';
import { dawBadge } from './theme';

function confirmAction(title, message, confirmLabel, onConfirm) {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.confirm(`${title}\n\n${message}`)) {
      onConfirm();
    }
    return;
  }
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: confirmLabel, style: 'destructive', onPress: onConfirm },
  ]);
}

export default function BankPanel({
  C,
  daw,
  dawName,
  banks,
  activeId,
  onClose,
  onRecall,
  onSave,
  onReset,
  onDelete,
  onRename,
}) {
  const styles = useMemo(() => makeStyles(C), [C]);
  const [page, setPage] = useState(() => {
    const active = Number.isInteger(activeId) ? activeId : 0;
    return Math.max(0, Math.min(PAGE_COUNT - 1, Math.floor(active / PER_PAGE)));
  });
  const [editingId, setEditingId] = useState(null);
  const [renaming, setRenaming] = useState(null);

  const first = page * PER_PAGE;

  const requestSave = (id) =>
    confirmAction(
      'Save Bank',
      'Save the current rig state to this bank?',
      'Save',
      () => {
        onSave(id);
        setEditingId(id);
      }
    );

  const requestReset = (id) => {
    if (!banks[id]?.baseline) return;
    confirmAction(
      'Reset Bank',
      'Restore this bank to its first saved state?',
      'Reset',
      () => {
        onReset(id);
        setEditingId(id);
      }
    );
  };

  const requestDelete = (id) => {
    if (!banks[id]?.snapshot) return;
    confirmAction(
      'Delete Bank',
      'Delete this bank and all its data?',
      'Delete',
      () => {
        onDelete(id);
        setEditingId(null);
      }
    );
  };

  const renderPad = (id) => {
    const bank = banks[id];
    const active = activeId === id;
    const saved = !!bank?.snapshot;
    const editing = editingId === id;
    const status = saved ? (active ? 'ACTIVE' : 'SAVED') : 'EMPTY';
    const subtitle = bank?.name ? `#${id + 1} · ${status}` : status;
    return (
      <Pressable
        key={id}
        style={[
          styles.pad,
          active && styles.padActive,
          !active && saved && styles.padSaved,
          editing && styles.padEditing,
        ]}
        onPress={() => {
          if (saved) {
            onRecall(id);
            setEditingId(null);
          } else {
            setEditingId(id);
          }
        }}
        onLongPress={() => setEditingId(id)}
        delayLongPress={450}
      >
        <View style={styles.padTitleRow}>
          <Text
            style={[
              styles.padTitle,
              active && styles.padTitleActive,
              !active && !saved && styles.padTitleEmpty,
            ]}
            numberOfLines={1}
            adjustsFontSizeToFit
          >
            {bankName(bank, id)}
          </Text>
          {active ? <View style={styles.padDot} /> : null}
        </View>
        <Text
          style={[
            styles.padSub,
            active && styles.padSubActive,
            !active && !saved && styles.padSubEmpty,
          ]}
          numberOfLines={1}
        >
          {subtitle}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={styles.card}>
      <View style={styles.titleRow}>
        <Text style={styles.title}>BANKS</Text>
        <Text style={styles.dawBadge}>{dawBadge(daw)}</Text>
        <Text style={styles.hint} numberOfLines={1}>
          40 SLOTS · TAP SAVED · HOLD TO EDIT
        </Text>
        <View style={styles.spacer} />
        <Pressable style={styles.close} onPress={onClose}>
          <Text style={styles.closeText}>×</Text>
        </Pressable>
      </View>

      <View style={styles.pager}>
        <Pressable
          style={[styles.pagerBtn, page === 0 && styles.pagerBtnOff]}
          disabled={page === 0}
          onPress={() => setPage((p) => Math.max(0, p - 1))}
        >
          <Text style={[styles.pagerText, page === 0 && styles.pagerTextOff]}>‹</Text>
        </Pressable>
        <Text style={styles.pageLabel}>
          PAGE {page + 1} / {PAGE_COUNT}
        </Text>
        <Pressable
          style={[
            styles.pagerBtn,
            page === PAGE_COUNT - 1 && styles.pagerBtnOff,
          ]}
          disabled={page === PAGE_COUNT - 1}
          onPress={() => setPage((p) => Math.min(PAGE_COUNT - 1, p + 1))}
        >
          <Text
            style={[
              styles.pagerText,
              page === PAGE_COUNT - 1 && styles.pagerTextOff,
            ]}
          >
            ›
          </Text>
        </Pressable>
        <View style={styles.spacer} />
        <Text style={styles.pageHint} numberOfLines={1}>
          {PER_PAGE} PADS PER PAGE
        </Text>
      </View>

      <View style={styles.grid}>
        {Array.from({ length: PER_PAGE }, (_, i) => renderPad(first + i))}
      </View>

      <View style={styles.editor}>
        {renaming ? (
          <View style={styles.renameRow}>
            <TextInput
              style={styles.renameInput}
              value={renaming.text}
              onChangeText={(text) => setRenaming({ ...renaming, text })}
              placeholder={`BANK ${renaming.id + 1}`}
              placeholderTextColor={C.textDim}
              autoFocus
              maxLength={24}
              onSubmitEditing={() => {
                onRename(renaming.id, renaming.text);
                setRenaming(null);
              }}
            />
            <Pressable
              style={[styles.action, { borderColor: C.green }]}
              onPress={() => {
                onRename(renaming.id, renaming.text);
                setRenaming(null);
              }}
            >
              <Text style={[styles.actionText, { color: C.green }]}>OK</Text>
            </Pressable>
            <Pressable style={styles.action} onPress={() => setRenaming(null)}>
              <Text style={styles.actionText}>CANCEL</Text>
            </Pressable>
          </View>
        ) : editingId != null ? (
          <View style={styles.editRow}>
            <View style={styles.editTitleWrap}>
              <Text style={styles.editTitle} numberOfLines={1}>
                {bankName(banks[editingId], editingId)}
              </Text>
              <Text style={styles.editSub} numberOfLines={1}>
                BANK {editingId + 1} · {banks[editingId]?.snapshot ? 'SAVED' : 'EMPTY'}
              </Text>
            </View>
            <Pressable
              style={[styles.action, { borderColor: C.green }]}
              onPress={() => requestSave(editingId)}
            >
              <Text style={[styles.actionText, { color: C.green }]}>SAVE</Text>
            </Pressable>
            <Pressable
              style={[styles.action, { borderColor: C.cyan }]}
              onPress={() =>
                setRenaming({
                  id: editingId,
                  text: banks[editingId]?.name || '',
                })
              }
            >
              <Text style={[styles.actionText, { color: C.cyan }]}>RENAME</Text>
            </Pressable>
            <Pressable
              style={[
                styles.action,
                { borderColor: banks[editingId]?.baseline ? C.amber : C.surfaceEdge },
              ]}
              disabled={!banks[editingId]?.baseline}
              onPress={() => requestReset(editingId)}
            >
              <Text
                style={[
                  styles.actionText,
                  { color: banks[editingId]?.baseline ? C.amber : C.textDim },
                ]}
              >
                RESET
              </Text>
            </Pressable>
            <Pressable
              style={[
                styles.action,
                { borderColor: banks[editingId]?.snapshot ? C.red : C.surfaceEdge },
              ]}
              disabled={!banks[editingId]?.snapshot}
              onPress={() => requestDelete(editingId)}
            >
              <Text
                style={[
                  styles.actionText,
                  { color: banks[editingId]?.snapshot ? C.red : C.textDim },
                ]}
              >
                DELETE
              </Text>
            </Pressable>
          </View>
        ) : (
          <Text style={styles.editorHint}>
            TAP A SAVED PAD TO RECALL · LONG PRESS TO EDIT
          </Text>
        )}
      </View>
    </View>
  );
}

const makeStyles = (C) =>
  StyleSheet.create({
    card: {
      width: '94%',
      maxWidth: 560,
      height: '92%',
      maxHeight: '92%',
      backgroundColor: C.popover,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: C.panelEdge,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginBottom: 10,
    },
    title: {
      color: C.textWhite,
      fontSize: 11,
      fontWeight: '800',
      letterSpacing: 2,
    },
    dawBadge: {
      color: C.cyan,
      fontSize: 8,
      fontWeight: '800',
      letterSpacing: 0.6,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
      borderWidth: 1,
      borderColor: `${C.cyan}73`,
      backgroundColor: C.inset,
    },
    hint: {
      flexShrink: 1,
      color: C.textDim,
      fontSize: 8,
      fontWeight: '700',
      letterSpacing: 0.6,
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
    pager: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 8,
    },
    pagerBtn: {
      width: 30,
      height: 24,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      backgroundColor: C.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pagerBtnOff: { borderColor: C.panelEdge },
    pagerText: { color: C.textWhite, fontSize: 14, fontWeight: '800' },
    pagerTextOff: { color: C.textDim },
    pageLabel: {
      color: C.textGray,
      fontSize: 9,
      fontWeight: '800',
      letterSpacing: 1,
      fontVariant: ['tabular-nums'],
    },
    pageHint: {
      color: C.textDim,
      fontSize: 7,
      fontWeight: '700',
      letterSpacing: 0.5,
    },
    grid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    pad: {
      width: '23.5%',
      height: 84,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: C.panelEdge,
      backgroundColor: C.inset,
      paddingHorizontal: 6,
      paddingVertical: 8,
      justifyContent: 'center',
    },
    padActive: {
      backgroundColor: C.cyan,
      borderColor: C.cyan,
    },
    padSaved: {
      backgroundColor: C.surface,
      borderColor: `${C.cyan}73`,
    },
    padEditing: {
      borderColor: C.blue,
      borderWidth: 2,
    },
    padTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    padTitle: {
      flexShrink: 1,
      color: C.textWhite,
      fontSize: 11,
      fontWeight: '800',
      letterSpacing: 0.6,
    },
    padTitleActive: { color: C.onAccent },
    padTitleEmpty: { color: C.textDim },
    padDot: {
      width: 5,
      height: 5,
      borderRadius: 3,
      backgroundColor: C.onAccent,
    },
    padSub: {
      color: C.textGray,
      fontSize: 7,
      fontWeight: '700',
      letterSpacing: 0.9,
      marginTop: 3,
    },
    padSubActive: { color: `${C.onAccent}BF` },
    padSubEmpty: { color: C.textDim },
    editor: {
      height: 46,
      justifyContent: 'center',
      marginTop: 10,
    },
    editRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    editTitleWrap: { flex: 1, minWidth: 90 },
    editTitle: {
      color: C.textWhite,
      fontSize: 9,
      fontWeight: '800',
      letterSpacing: 0.6,
    },
    editSub: {
      color: C.textDim,
      fontSize: 7,
      fontWeight: '700',
      letterSpacing: 0.5,
      marginTop: 1,
    },
    action: {
      paddingHorizontal: 7,
      paddingVertical: 5,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      backgroundColor: C.surface,
    },
    actionText: {
      color: C.textGray,
      fontSize: 8,
      fontWeight: '800',
      letterSpacing: 0.6,
    },
    renameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    renameInput: {
      flex: 1,
      color: C.textWhite,
      fontSize: 12,
      backgroundColor: C.inset,
      borderWidth: 1,
      borderColor: C.surfaceEdge,
      borderRadius: 7,
      paddingHorizontal: 9,
      paddingVertical: 6,
    },
    editorHint: {
      color: C.textDim,
      fontSize: 8,
      fontWeight: '700',
      letterSpacing: 0.8,
      textAlign: 'center',
    },
  });
