# REAPER companion script

This folder holds the REAPER side of the MIDI Controller bridge.

## What it does

The bridge writes app commands to

```
%TEMP%\AbletonBridgeMixer\commands.json
```

and `JarvisBridge.lua` mirrors REAPER back to

```
%TEMP%\AbletonBridgeMixer\state.json
```

using the same JSON schema as the Ableton remote script, with `"daw": "reaper"`.

## Install

The Windows setup does this automatically. To install by hand:

1. Copy this folder to

   ```
   %APPDATA%\REAPER\Scripts\JarvisBridge\
   ```

2. In REAPER, open **Actions > Show action list**, choose **New action >
   Load ReaScript...**, and select `JarvisBridge.lua`.

3. To start it with REAPER, copy `__startup.lua` to
   `%APPDATA%\REAPER\Scripts\__startup.lua`. If that file already exists, add
   the loader block from `__startup.lua` to the end of it instead of replacing
   it.

4. In the iOS app, open Settings and choose **REAPER** under DAW.

## Mapping

| App control | REAPER target |
| --- | --- |
| Track N fader / pan | Media track N |
| Device D | FX slot D on that track (slot 0 is normally the instrument) |
| Device parameter P | `TrackFX_SetParamNormalized(track, D, P, value)` |
| Return 0 / 1 | First two tracks that receive a send |
| Master | Master track |
| Transport / tempo / metronome / record | Native REAPER actions |
| Select track | Selects the matching media track |

REAPER has no session-view clips, so clip commands are ignored and the app
hides clip controls for this DAW.
