"""Studio One -> app relay.

Studio One drives the Jarvis Bridge 16 control surface over loopMIDI;
the surface echoes every host-side change back on the same port. This
listener decodes that echo and emits a ``mixer_state`` payload in
exactly the shape the Ableton remote script uses, so the phone app
needs no DAW-specific code.

Wire format (mirrors the app's Ableton mapping)
-----------------------------------------------
Volume       CC 7  on channel (0-7 -> 0-7, 8-14 -> 9-15, master -> 8)
Pan          CC 10 on the same channels
Record arm   Notes 0x20-0x2F (record) and 0x30-0x3F (arm) channel 0
Mute         Notes 0x40-0x4F                            channel 0
Solo         Notes 0x50-0x5F                            channel 0
Play/Stop    Notes 0x60 / 0x61                          channel 0
Record       Note  0x62                                 channel 0
Click        Note  0x63                                 channel 0

Channel 8 also carries the name/selection mirror stream:
Track names  CC 85 (target strip index), CC 86 (byte length) and one
             CC 88 per 7-bit ASCII byte of the channel display name.
Selection    CC 103+i, data2 >= 1 when channel i is selected in the host.
Insert/send  CC 75/76/77 (insert slots) and CC 78/79/80 (send slots);
             one byte per CC of the focus (selected) channel's slot names.
App->host    CC 60+i (bridge -> surface only; a Toggle mapping selects
             the channel in the host).

The iOS lower section and the Ableton Main Section share MIDI ch8.
CC7/CC10 -> MasterBank (master volume / pan).
CC91 -> FX slot (synthesized return A; Studio One does not expose an FX
        bank, so the iOS FX fader is a synthetic return channel).
CC94 -> BUS slot (synthesized return B; same caveat).

The surface binding (`JarvisBridgeMappings.surface.xml`) places only
TRACK slips in the ChannelBankElement (RemoteBank), while the MASTER
strip (strip 15) lives in its own MasterBank so the two masters do not
double-assign to the same bank and the mixer does not mix channels.

"""

import asyncio
import logging
import threading
import time
from typing import Any, Awaitable, Callable, List, Optional

from core.winmidi import WinMmInput, WinMmOutput, get_input_devices, get_output_devices

logger = logging.getLogger(__name__)

INPUT_PORT_NAME = "loopMIDI Port"
TRACK_COUNT = 15  # The app caps the mixer at 15 strips.
MASTER_INDEX = 15
EMIT_INTERVAL = 0.05  # Coalesce bursts into one frame every 50 ms.
REFRESH_SECONDS = 1.0  # Keepalive re-push so late joiners get state.
# Control change the surface script treats as "re-send every mapped value".
# It is not bound to any control, so Studio One never changes a parameter; the
# device script just calls hostDevice.invalidateAll().
REFRESH_CC = 119
# Control change the device script sends from onExit so the bridge stops
# mirroring a host that is no longer there.
GOODBYE_CC = 118
# Track-name stream from the surface (ChannelNameHandler): CC 85 = target
# index, CC 86 = byte length, CC 88 = one 7-bit ASCII byte per message.
NAME_TARGET_CC = 85
NAME_LEN_CC = 86
NAME_CHAR_CC = 88
MAX_NAME_BYTES = 40
# Selection feedback: channel i pushes CC 103+i with data2 0/127 whenever the
# host selection changes (plain Value mapping of selectValue$ch, no JS).
SELECT_MIRROR_BASE_CC = 103
# App-tapped selection rides CC 60+i on channel 8 to the surface, where a
# momentary Toggle mapping selects the channel in the host.
SELECT_REQUEST_BASE_CC = 60
# Focus-channel insert/send slot names streamed by the focus channel's
# slot-name controls: inserts ride CC 75 (slot index), CC 76 (length),
# CC 77 (one 7-bit byte per message); sends ride CC 78/79/80.
INSERT_SLOT_CC = 75
INSERT_SLOT_LEN_CC = 76
INSERT_SLOT_BYTE_CC = 77
SEND_SLOT_CC = 78
SEND_SLOT_LEN_CC = 79
SEND_SLOT_BYTE_CC = 80
FOCUS_SLOT_COUNT = 8
# Focused-device parameters streamed by the generic mapping: titles ride
# CC 95 (index), CC 96 (length), CC 97 (one 7-bit byte per message); values
# ride CC 98/99/100. Index = parameter slot 0..15.
PARAM_TITLE_CC = 95
PARAM_TITLE_LEN_CC = 96
PARAM_TITLE_BYTE_CC = 97
PARAM_VALUE_CC = 98
PARAM_VALUE_LEN_CC = 99
PARAM_VALUE_BYTE_CC = 100
PARAM_COUNT = 16
# App-tapped insert/send: CC 20+i opens insert slot i, CC 28+i opens send i.
INSERT_REQUEST_BASE_CC = 20
SEND_REQUEST_BASE_CC = 28
# A host that only answers with a couple of strips (stale loopMIDI residue)
# would otherwise shrink the app's mixer. Wait briefly for the full dump.
PARTIAL_GRACE_SECONDS = 2.0

# wire channel -> strip index (app layout: 0-7 -> 0-7, 9-15 -> 8-14, 8 -> master)
_CHANNEL_TO_STRIP = {ch: strip for strip in range(TRACK_COUNT) for ch in ([strip if strip < 8 else strip + 1])}
_CHANNEL_TO_STRIP[8] = MASTER_INDEX


def strip_for_channel(channel: int) -> Optional[int]:
    return _CHANNEL_TO_STRIP.get(channel)


def channel_for_strip(strip: int) -> int:
    if strip == MASTER_INDEX:
        return 8
    return strip if strip < 8 else strip + 1


class StudioOneMirror:
    """Watches loopMIDI and relays mixer_state payloads."""

    def __init__(self, on_message: Callable[[dict[str, Any]], Awaitable[None]]) -> None:
        self._on_message = on_message
        self._listener: Optional[WinMmInput] = None
        self._lock = threading.Lock()
        self._volumes: List[float] = [100 / 127] * 16
        self._pans: List[float] = [0.0] * 16
        self._armed: List[bool] = [False] * 16
        self._mute: List[bool] = [False] * 16
        self._solo: List[bool] = [False] * 16
        # Real channel names streamed by the surface (None until the host
        # reports one); the emit falls back to "Track N" otherwise.
        self._names: List[Optional[str]] = [None] * TRACK_COUNT
        # Tri-state per strip: None = name never reported, True = real
        # name present, False = host reports an empty display line, which
        # means the remote slot is unassigned (not a DAW track) — skip it
        # so the app shows exactly as many strips as the DAW's mixer.
        self._name_known: List[Optional[bool]] = [None] * TRACK_COUNT
        self._selected: int = -1
        # Name reassembly buffer for the CC 85/86/88 burst on ch8.
        self._name_target: int = -1
        self._name_len: int = 0
        self._name_bytes = bytearray()
        # Focus-channel insert/send slot names (the popover shows the
        # selected channel's chain); index = slot 0..7.
        self._focus_inserts: List[Optional[str]] = [None] * FOCUS_SLOT_COUNT
        self._focus_sends: List[Optional[str]] = [None] * FOCUS_SLOT_COUNT
        # Slot-name reassembly buffer for the CC 75-80 burst on ch8.
        self._slot_kind: Optional[str] = None  # "insert" | "send"
        self._slot_target: int = -1
        self._slot_len: int = 0
        self._slot_bytes = bytearray()
        # Focused-device parameters (generic mapping page 0). Cleared when
        # the app asks to focus a different insert/send.
        self._param_titles: List[Optional[str]] = [None] * PARAM_COUNT
        self._param_values: List[Optional[str]] = [None] * PARAM_COUNT
        self._param_kind: Optional[str] = None  # "title" | "value"
        self._param_target: int = -1
        self._param_len: int = 0
        self._param_bytes = bytearray()
        self._playing = False
        self._recording = False
        self._metronome = False
        # iOS lower section for studioone/other DAWs:
        # [FX, BUS] as dedicated internal slots. studioone's surface never maps
        # CC91/CC94 on the wire — they carry the iOS FX and BUS faders before
        # being echoed back here as synthetic return channels.
        self._returns = [47 / 127.0, 90 / 127.0]
        self._dirty = False
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._emit_task: Optional[asyncio.Task[None]] = None
        self._last_emit = 0.0
        self._surface_heard = False
        # Which strips the surface has actually reported. Values for strips
        # that were never heard are never emitted: the app must show an honest
        # "waiting" instead of fabricated defaults.
        self._seen: List[bool] = [False] * TRACK_COUNT
        self._seen_master = False
        self._first_seen_at: Optional[float] = None
        self._refresh_out: Optional[WinMmOutput] = None
        self._refresh_handle: Optional[Any] = None
        self._ticker_task: Optional[asyncio.Task[None]] = None

    # -- lifecycle --------------------------------------------------------

    def start(self, loop: Optional[asyncio.AbstractEventLoop] = None) -> None:
        if self._listener is not None:
            return
        self._loop = loop
        devices = get_input_devices()
        wanted = INPUT_PORT_NAME.lower()
        match = next((index for index, name in devices if name.lower() == wanted), None)
        if match is None:
            logger.warning(
                "Studio One: MIDI input '%s' not found among %s; "
                "create a loopMIDI port named exactly '%s' to enable it",
                INPUT_PORT_NAME, [name for _, name in devices] or "(none)",
                INPUT_PORT_NAME,
            )
            return
        try:
            self._listener = WinMmInput(match, INPUT_PORT_NAME, self._on_midi)
        except OSError as error:
            logger.warning("Studio One: could not open loopMIDI input: %s", error)
            return
        logger.info("Studio One: watching loopMIDI input (device %d)", match)
        # A fresh process has heard nothing yet. Clear anything the app cached
        # from a previous bridge session, then ask the surface for a snapshot.
        self._seen = [False] * TRACK_COUNT
        self._seen_master = False
        self._surface_heard = False
        self._first_seen_at = None
        self._open_refresh_output()
        if self._loop is not None:
            loop = self._loop

            def _clear_and_refresh() -> None:
                loop.create_task(self._emit_once(force_empty=True))
                self._request_refresh()

            loop.call_soon_threadsafe(_clear_and_refresh)
            # Studio One only emits a frame after the first MIDI event; the app
            # would sit on its "waiting" screen until then. Keepalive emits close
            # the gap, and also keep the relay fresh for reconnecting clients.
            self._refresh_handle = loop.call_later(REFRESH_SECONDS, self._kick_refresh)

    def _open_refresh_output(self) -> None:
        """Opens the loopMIDI output used to ask the surface for a snapshot."""
        if self._refresh_out is not None:
            return
        wanted = INPUT_PORT_NAME.lower()
        match = next(
            (index for index, name in get_output_devices() if name.lower() == wanted),
            None,
        )
        if match is None:
            logger.warning(
                "Studio One: MIDI output '%s' not found; the surface cannot be "
                "asked for a snapshot after a bridge restart",
                INPUT_PORT_NAME,
            )
            return
        try:
            self._refresh_out = WinMmOutput(match, INPUT_PORT_NAME)
        except OSError as error:
            logger.warning("Studio One: could not open refresh output: %s", error)

    def _request_refresh(self) -> None:
        """Asks the surface to re-send every mapped parameter.

        The device script maps CC 119 to hostDevice.invalidateAll(), which
        makes Studio One push a complete snapshot. Without this a bridge-only
        restart would only ever see whatever loopMIDI happened to replay.
        """
        out = self._refresh_out
        if out is None:
            self._open_refresh_output()
            out = self._refresh_out
        if out is None:
            return
        if out.send_short(0xB0, REFRESH_CC, 127):
            return
        # Creating or destroying a virtual MIDI port changes the Windows
        # device list and invalidates winmm handles opened earlier, so a DAW
        # switch can leave this handle dead. Reopen it and retry.
        self._refresh_out = None
        try:
            out.close()
        except Exception:
            pass
        self._open_refresh_output()
        if self._refresh_out is not None:
            self._refresh_out.send_short(0xB0, REFRESH_CC, 127)

    def request_device(self, kind: str, slot: int) -> None:
        """Asks the surface to focus an insert/send so its parameters stream.

        The app taps an insert/send row; the surface mapping turns CC 20+i /
        28+i into reqInsert$i / reqSend$i, and the component opens that
        device's editor, which makes Studio One publish its parameter titles
        and values on the generic mapping. The cached parameter list is
        cleared first so the app never shows the previous device's values.
        """
        if not 0 <= slot < FOCUS_SLOT_COUNT:
            return
        with self._lock:
            self._param_titles = [None] * PARAM_COUNT
            self._param_values = [None] * PARAM_COUNT
            self._param_kind = None
            self._param_target = -1
            self._param_len = 0
            self._param_bytes = bytearray()
        cc = (SEND_REQUEST_BASE_CC if kind == "send" else INSERT_REQUEST_BASE_CC) + slot
        out = self._refresh_out
        if out is None:
            self._open_refresh_output()
            out = self._refresh_out
        if out is None:
            return
        try:
            out.send_short(0xB8, cc, 127)
        except Exception:
            logger.exception("Studio One: could not request device %s %d", kind, slot)

    def _is_complete(self) -> bool:
        return all(self._seen) and self._seen_master

    def _kick_refresh(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        self._refresh_handle = loop.call_later(REFRESH_SECONDS, self._kick_refresh)
        # Keep asking until the whole surface has answered, so a snapshot that
        # was missed (bridge restart, host restart) is recovered.
        if not self._is_complete():
            self._request_refresh()
        # Until the surface has proven it is loaded (first strip heard), emit
        # nothing; the app should show "waiting for studio one", not flat
        # demo snapshots.
        if not self._surface_heard:
            return
        if self._ticker_task is None or self._ticker_task.done():
            self._ticker_task = loop.create_task(self._emit_once())

    def _surface_gone(self) -> None:
        """The surface told us it is exiting; stop mirroring a dead host."""
        with self._lock:
            self._seen = [False] * TRACK_COUNT
            self._seen_master = False
            self._surface_heard = False
            self._first_seen_at = None
            self._selected = -1
            self._name_known = [None] * TRACK_COUNT
            self._slot_kind = None
            self._slot_target = -1
            self._slot_len = 0
            self._slot_bytes = bytearray()
        logger.info("Studio One: surface exited; waiting for a new snapshot")
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(
                lambda: loop.create_task(self._emit_once(force_empty=True))
            )

    def stop(self) -> None:
        listener, self._listener = self._listener, None
        if self._refresh_handle is not None:
            self._refresh_handle.cancel()
            self._refresh_handle = None
        if listener is not None:
            listener.close()
        refresh_out, self._refresh_out = self._refresh_out, None
        if refresh_out is not None:
            refresh_out.close()
        if self._emit_task is not None and self._loop is not None:
            self._loop.call_soon_threadsafe(self._cancel_emit_task)

    def _cancel_emit_task(self) -> None:
        if self._emit_task is not None:
            self._emit_task.cancel()
            self._emit_task = None

    # -- MIDI decoding -----------------------------------------------------

    def _on_midi(self, status: int, data1: int, data2: int) -> None:
        kind = status & 0xF0
        if kind == 0xB0 and data1 == GOODBYE_CC:
            self._surface_gone()
            return
        try:
            changed = self._decode(status, data1, data2)
        except Exception:  # never kill the WinMM thread
            logger.exception("Studio One: failed to decode %02X %02X %02X", status, data1, data2)
            return
        if not changed:
            return
        # Only real mixer values prove the surface is bound. Transport echoes
        # alone must not make the app believe a mixer snapshot exists.
        if not self._surface_heard and (self._seen_master or any(self._seen)):
            self._surface_heard = True
            logger.info("Studio One: first mixer values heard; mirror is live")
        self._request_emit()

    def _mark_seen(self, index: int) -> None:
        """Records that the host reported a real value for this strip."""
        if index == MASTER_INDEX:
            self._seen_master = True
        elif 0 <= index < TRACK_COUNT:
            self._seen[index] = True
        else:
            return
        if self._first_seen_at is None:
            self._first_seen_at = time.monotonic()

    def _decode(self, status: int, data1: int, data2: int) -> bool:
        kind = status & 0xF0
        channel = status & 0x0F
        if kind == 0xB0:  # Control change
            if channel == 8:  # MAIN SECTION + name/selection mirror stream.
                               # CC 7 (master volume), CC 10 (master pan), CC 91/94
                               # (synthetic FX/BUS), CC 85/86/88 (name bytes) and
                               # CC 103+i (selection feedback) all ride this channel.
                if data1 == 7:  # master volume
                    self._volumes[MASTER_INDEX] = data2 / 127.0
                    self._mark_seen(MASTER_INDEX)
                    return True
                if data1 == 10:  # master pan
                    self._pans[MASTER_INDEX] = round(
                        max(-1.0, min(1.0, (data2 - 64) / 64.0)), 4
                    )
                    self._mark_seen(MASTER_INDEX)
                    return True
                if data1 == 91:  # FX return slot (synthetic echo for the iOS FX fader)
                    self._returns[0] = data2 / 127.0
                    return True
                if data1 == 94:  # BUS slot (synthetic echo for the iOS BUS fader)
                    self._returns[1] = data2 / 127.0
                    return True
                if data1 == NAME_TARGET_CC:  # name stream: index of the strip
                    index = data2
                    self._name_target = index if 0 <= index < TRACK_COUNT else -1
                    self._name_len = 0
                    self._name_bytes = bytearray()
                    return False
                if data1 == NAME_LEN_CC:  # name stream: expected byte count
                    self._name_len = data2
                    if self._name_len == 0 and 0 <= self._name_target < TRACK_COUNT:
                        # The host reports an empty name (unnamed channel).
                        self._names[self._name_target] = None
                        self._name_known[self._name_target] = False
                        self._name_target = -1
                        self._name_bytes = bytearray()
                        return True
                    return False
                if data1 == NAME_CHAR_CC:  # name stream: one 7-bit ASCII byte
                    if not 0 <= self._name_target < TRACK_COUNT:
                        return False
                    if self._name_len <= 0:
                        return False
                    if len(self._name_bytes) < self._name_len:
                        self._name_bytes.append(data2 & 0x7F)
                    if len(self._name_bytes) >= self._name_len:
                        text = (
                            bytes(self._name_bytes)
                            .decode("ascii", errors="replace")
                            .strip()
                        )
                        self._names[self._name_target] = text or None
                        self._name_known[self._name_target] = bool(text)
                        self._name_target = -1
                        self._name_bytes = bytearray()
                        return True
                    return False
                if data1 in (INSERT_SLOT_CC, SEND_SLOT_CC):  # slot-name stream: slot + kind
                    self._slot_kind = "insert" if data1 == INSERT_SLOT_CC else "send"
                    index = data2
                    self._slot_target = index if 0 <= index < FOCUS_SLOT_COUNT else -1
                    self._slot_len = 0
                    self._slot_bytes = bytearray()
                    return False
                if data1 in (INSERT_SLOT_LEN_CC, SEND_SLOT_LEN_CC):  # slot-name stream: length
                    expected = "insert" if data1 == INSERT_SLOT_LEN_CC else "send"
                    if self._slot_kind != expected:
                        return False
                    self._slot_len = data2
                    if self._slot_len == 0 and 0 <= self._slot_target < FOCUS_SLOT_COUNT:
                        # The host reports an empty slot name (no device there).
                        target_list = (
                            self._focus_inserts if expected == "insert" else self._focus_sends
                        )
                        target_list[self._slot_target] = None
                        self._slot_target = -1
                        self._slot_bytes = bytearray()
                        return True
                    return False
                if data1 in (INSERT_SLOT_BYTE_CC, SEND_SLOT_BYTE_CC):  # slot-name stream: one byte
                    expected = "insert" if data1 == INSERT_SLOT_BYTE_CC else "send"
                    if self._slot_kind != expected:
                        return False
                    if not 0 <= self._slot_target < FOCUS_SLOT_COUNT:
                        return False
                    if self._slot_len <= 0:
                        return False
                    if len(self._slot_bytes) < self._slot_len:
                        self._slot_bytes.append(data2 & 0x7F)
                    if len(self._slot_bytes) >= self._slot_len:
                        text = (
                            bytes(self._slot_bytes)
                            .decode("ascii", errors="replace")
                            .strip()
                        )
                        target_list = (
                            self._focus_inserts if expected == "insert" else self._focus_sends
                        )
                        target_list[self._slot_target] = text or None
                        self._slot_target = -1
                        self._slot_bytes = bytearray()
                        return True
                    return False
                if data1 in (PARAM_TITLE_CC, PARAM_VALUE_CC):  # device params: index + kind
                    self._param_kind = "title" if data1 == PARAM_TITLE_CC else "value"
                    index = data2
                    self._param_target = index if 0 <= index < PARAM_COUNT else -1
                    self._param_len = 0
                    self._param_bytes = bytearray()
                    return False
                if data1 in (PARAM_TITLE_LEN_CC, PARAM_VALUE_LEN_CC):  # device params: length
                    expected = "title" if data1 == PARAM_TITLE_LEN_CC else "value"
                    if self._param_kind != expected:
                        return False
                    self._param_len = data2
                    if self._param_len == 0 and 0 <= self._param_target < PARAM_COUNT:
                        target_list = (
                            self._param_titles if expected == "title" else self._param_values
                        )
                        target_list[self._param_target] = None
                        self._param_target = -1
                        self._param_bytes = bytearray()
                        return True
                    return False
                if data1 in (PARAM_TITLE_BYTE_CC, PARAM_VALUE_BYTE_CC):  # device params: one byte
                    expected = "title" if data1 == PARAM_TITLE_BYTE_CC else "value"
                    if self._param_kind != expected:
                        return False
                    if not 0 <= self._param_target < PARAM_COUNT:
                        return False
                    if self._param_len <= 0:
                        return False
                    if len(self._param_bytes) < self._param_len:
                        self._param_bytes.append(data2 & 0x7F)
                    if len(self._param_bytes) >= self._param_len:
                        text = (
                            bytes(self._param_bytes)
                            .decode("ascii", errors="replace")
                            .strip()
                        )
                        target_list = (
                            self._param_titles if expected == "title" else self._param_values
                        )
                        target_list[self._param_target] = text or None
                        self._param_target = -1
                        self._param_bytes = bytearray()
                        return True
                    return False
                if SELECT_MIRROR_BASE_CC <= data1 < SELECT_MIRROR_BASE_CC + TRACK_COUNT:
                    index = data1 - SELECT_MIRROR_BASE_CC
                    if data2 >= 1:
                        if self._selected != index:
                            self._selected = index
                            return True
                        return False
                    if self._selected == index:
                        self._selected = -1
                        return True
                    return False
                return False
            strip = strip_for_channel(channel)
            if strip is None:
                return False
            if data1 == 7:  # volume
                self._volumes[strip] = data2 / 127.0
                self._mark_seen(strip)
                return True
            if data1 == 10:  # pan
                self._pans[strip] = round(
                    max(-1.0, min(1.0, (data2 - 64) / 64.0)), 4
                )
                self._mark_seen(strip)
                return True
            return False
        if kind == 0x90 or kind == 0x80:  # Note on / off
            on = kind == 0x90 and data2 > 0
            note = data1
            if 0x20 <= note <= 0x2F:  # record (recordArmed mirror)
                index = note - 0x20
                self._armed[index] = on
                self._mark_seen(index)
                return True
            if 0x30 <= note <= 0x3F:  # arm (recordArmed mirror)
                index = note - 0x30
                self._armed[index] = on
                self._mark_seen(index)
                return True
            if 0x40 <= note <= 0x4F:  # mute
                index = note - 0x40
                self._mute[index] = on
                self._mark_seen(index)
                return True
            if 0x50 <= note <= 0x5F:  # solo
                index = note - 0x50
                self._solo[index] = on
                self._mark_seen(index)
                return True
            if note == 0x60:  # play
                if on:
                    self._playing = True
                    return True
                return False
            if note == 0x61:  # stop
                if on:
                    self._playing = False
                    return True
                return False
            if note == 0x62:  # transport record
                self._recording = on
                return True
            if note == 0x63:  # click / metronome
                self._metronome = on
                return True
            return False
        return False

    # -- emit pipeline -------------------------------------------------------

    def _request_emit(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        with self._lock:
            self._dirty = True

        def _launch() -> None:
            if self._emit_task is None or self._emit_task.done():
                self._emit_task = loop.create_task(self._emit_when_ready())

        loop.call_soon_threadsafe(_launch)

    async def _emit_when_ready(self) -> None:
        try:
            delay = EMIT_INTERVAL - (time.monotonic() - self._last_emit)
            if delay > 0:
                await asyncio.sleep(delay)
            loop = self._loop
            with self._lock:
                dirty = self._dirty
                self._dirty = False
            if not dirty and loop is not None:
                return
            await self._emit_once()
        except asyncio.CancelledError:
            pass

    async def _emit_once(self, force_empty: bool = False) -> None:
        with self._lock:
            seen = list(self._seen)
            seen_master = self._seen_master
            first_seen_at = self._first_seen_at
            volume = list(self._volumes)
            pan = list(self._pans)
            armed = list(self._armed)
            mute = list(self._mute)
            solo = list(self._solo)
            returns = list(self._returns)
            names = list(self._names)
            names_known = list(self._name_known)
            selected = self._selected
            focus_inserts = list(self._focus_inserts)
            focus_sends = list(self._focus_sends)
            param_titles = list(self._param_titles)
            param_values = list(self._param_values)
            playing = self._playing
            recording = self._recording
            metronome = self._metronome

        if not force_empty:
            # Never fabricate: a strip only appears once the host reported it.
            if not any(seen) and not seen_master:
                return
            # A stale loopMIDI replay can carry just a couple of strips. Give
            # the snapshot a moment to finish so the mixer does not shrink.
            if not self._is_complete() and first_seen_at is not None:
                if time.monotonic() - first_seen_at < PARTIAL_GRACE_SECONDS:
                    return

        self._last_emit = time.monotonic()
        tracks = []
        if not force_empty:
            for strip in range(TRACK_COUNT):
                if not seen[strip]:
                    continue
                if names_known[strip] is False:
                    # The remote slot exists but is unassigned in the DAW;
                    # it is not a track, so the app must not show it.
                    continue
                track: dict[str, Any] = {
                    "name": names[strip] or ("Track %d" % (strip + 1)),
                    "volume": round(volume[strip], 4),
                    "pan": round(pan[strip], 4),
                    "db": None,
                    "armed": armed[strip],
                    "mute": mute[strip],
                    "solo": solo[strip],
                    "slots": [],
                    "devices": [],
                }
                if strip == selected:
                    # The app's popover shows the selected channel's chain.
                    track["inserts"] = [n for n in focus_inserts if n]
                    track["sends"] = [n for n in focus_sends if n]
                    params = []
                    for index in range(PARAM_COUNT):
                        title = param_titles[index]
                        if not title:
                            continue
                        params.append(
                            {
                                "name": title,
                                "value": 0.0,
                                "text": param_values[index] or "",
                            }
                        )
                    track["device_params"] = params
                tracks.append(track)
        payload: dict[str, Any] = {
            "type": "mixer_state",
            "daw": "studioone",
            "tracks": tracks,
            "returns": [
                {"volume": round(returns[0], 4), "db": None},
                {"volume": round(returns[1], 4), "db": None},
            ] if not force_empty else [],
            "playing": playing if not force_empty else False,
            "record_mode": recording if not force_empty else False,
            "metronome": metronome if not force_empty else False,
            "tempo": 0.0,
            "selected": selected if not force_empty else -1,
        }
        if seen_master and not force_empty:
            payload["master"] = {
                "volume": round(volume[MASTER_INDEX], 4),
                "pan": round(pan[MASTER_INDEX], 4),
                "db": None,
            }
        await self._on_message(payload)
