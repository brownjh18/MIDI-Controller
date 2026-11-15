-- JarvisBridge.lua
--
-- REAPER companion script for the MIDI Controller iOS app.
--
-- Install
--   Copy this folder to
--       %APPDATA%\REAPER\Scripts\JarvisBridge\
--   then run the script once from
--       Actions > Show action list > New action > Load ReaScript...
--   To start it automatically, the installer also writes a small
--       %APPDATA%\REAPER\Scripts\__startup.lua
--   loader that runs this file whenever REAPER starts.
--
-- Transport
--   The desktop bridge (MidiBridge.exe) writes app commands to
--       %TEMP%\AbletonBridgeMixer\commands.json
--   and this script writes the mirrored set to
--       %TEMP%\AbletonBridgeMixer\state.json
--   using the same JSON schema as the Ableton remote script, plus
--   "daw": "reaper" so the bridge can tell the adapters apart.
--
-- Mapping
--   app track N           -> media track N (0-based)
--   app device D          -> FX slot D on that track (D = 0 is the first FX,
--                            which is normally the instrument)
--   app device D, param P -> TrackFX_SetParamNormalized(track, D, P, value)
--   app return 0/1        -> the first two tracks that receive a send
--   app master            -> the master track
--
-- REAPER has no session-view clips, so clip commands are ignored and the
-- registry marks clips as unsupported for this DAW.
--
-- Every API call is wrapped in pcall: an empty FX slot, a plug-in without
-- parameter names, or an older REAPER build must never stop the defer loop.

if _G.__JARVIS_BRIDGE_RUNNING then
  return
end
_G.__JARVIS_BRIDGE_RUNNING = true

local SCRIPT_BUILD = "reaper-1.0"
local DAW_ID = "reaper"

local MAX_TRACKS = 15
local MAX_EFFECTS = 8
local MAX_PARAMS = 16
local STATE_INTERVAL = 0.15

local function safe(fn, fallback)
  -- Returns every value the callback produced, so callers can read the
  -- (retval, buffer) pairs REAPER's string APIs use.
  local ok, first, second, third = pcall(fn)
  if ok then
    return first, second, third
  end
  return fallback
end

local function truthy(value)
  return value == true or value == 1
end

local function clamp(value, low, high)
  if value < low then return low end
  if value > high then return high end
  return value
end

-- ---------------------------------------------------------------------------
--  Tiny JSON codec (REAPER's Lua has no JSON library)
-- ---------------------------------------------------------------------------

local json = {}

local string_escapes = {
  ['"'] = '"',
  ["\\"] = "\\",
  ["/"] = "/",
  ["b"] = "\b",
  ["f"] = "\f",
  ["n"] = "\n",
  ["r"] = "\r",
  ["t"] = "\t",
}

local function utf8_char(code)
  if code < 0x80 then
    return string.char(code)
  elseif code < 0x800 then
    return string.char(0xC0 + math.floor(code / 0x40), 0x80 + code % 0x40)
  elseif code < 0x10000 then
    return string.char(
      0xE0 + math.floor(code / 0x1000),
      0x80 + math.floor(code / 0x40) % 0x40,
      0x80 + code % 0x40
    )
  end
  return string.char(
    0xF0 + math.floor(code / 0x40000),
    0x80 + math.floor(code / 0x1000) % 0x40,
    0x80 + math.floor(code / 0x40) % 0x40,
    0x80 + code % 0x40
  )
end

local parse_value

local function skip_ws(text, index)
  local _, last = text:find("^[ \t\r\n]*", index)
  return (last or (index - 1)) + 1
end

local function parse_string(text, index)
  local out = {}
  index = index + 1
  while true do
    local char = text:sub(index, index)
    if char == "" then
      error("unterminated string")
    elseif char == '"' then
      return table.concat(out), index + 1
    elseif char == "\\" then
      local escape = text:sub(index + 1, index + 1)
      if escape == "u" then
        local hex = text:sub(index + 2, index + 5)
        local code = tonumber(hex, 16)
        if not code then
          error("bad unicode escape")
        end
        index = index + 6
        if code >= 0xD800 and code <= 0xDBFF then
          local low_hex = text:sub(index, index + 5)
          local low = tonumber(low_hex:sub(3, 6), 16)
          if low_hex:sub(1, 2) == "\\u" and low and low >= 0xDC00 and low <= 0xDFFF then
            code = 0x10000 + (code - 0xD800) * 0x400 + (low - 0xDC00)
            index = index + 6
          end
        end
        out[#out + 1] = utf8_char(code)
      else
        out[#out + 1] = string_escapes[escape] or escape
        index = index + 2
      end
    else
      out[#out + 1] = char
      index = index + 1
    end
  end
end

local function parse_number(text, index)
  local token = text:match("^-?%d+%.?%d*[eE]?[-+]?%d*", index)
  if not token or token == "" then
    error("bad number")
  end
  return tonumber(token), index + #token
end

local function parse_array(text, index)
  local result = { __array = true }
  index = skip_ws(text, index + 1)
  if text:sub(index, index) == "]" then
    return result, index + 1
  end
  while true do
    local value
    value, index = parse_value(text, index)
    result[#result + 1] = value
    index = skip_ws(text, index)
    local char = text:sub(index, index)
    if char == "]" then
      return result, index + 1
    elseif char == "," then
      index = skip_ws(text, index + 1)
    else
      error("expected , or ]")
    end
  end
end

local function parse_object(text, index)
  local result = {}
  index = skip_ws(text, index + 1)
  if text:sub(index, index) == "}" then
    return result, index + 1
  end
  while true do
    if text:sub(index, index) ~= '"' then
      error("expected object key")
    end
    local key
    key, index = parse_string(text, index)
    index = skip_ws(text, index)
    if text:sub(index, index) ~= ":" then
      error("expected :")
    end
    index = skip_ws(text, index + 1)
    local value
    value, index = parse_value(text, index)
    result[key] = value
    index = skip_ws(text, index)
    local char = text:sub(index, index)
    if char == "}" then
      return result, index + 1
    elseif char == "," then
      index = skip_ws(text, index + 1)
    else
      error("expected , or }")
    end
  end
end

parse_value = function(text, index)
  index = skip_ws(text, index)
  local char = text:sub(index, index)
  if char == "{" then
    return parse_object(text, index)
  elseif char == "[" then
    return parse_array(text, index)
  elseif char == '"' then
    return parse_string(text, index)
  elseif char == "t" and text:sub(index, index + 3) == "true" then
    return true, index + 4
  elseif char == "f" and text:sub(index, index + 4) == "false" then
    return false, index + 5
  elseif char == "n" and text:sub(index, index + 3) == "null" then
    return nil, index + 4
  end
  return parse_number(text, index)
end

function json.decode(text)
  if type(text) ~= "string" or text == "" then
    return nil
  end
  local value
  value = parse_value(text, 1)
  return value
end

local function encode_string(value)
  local out = { '"' }
  for index = 1, #value do
    local char = value:sub(index, index)
    local code = value:byte(index)
    if char == '"' then
      out[#out + 1] = '\\"'
    elseif char == "\\" then
      out[#out + 1] = "\\\\"
    elseif char == "\n" then
      out[#out + 1] = "\\n"
    elseif char == "\r" then
      out[#out + 1] = "\\r"
    elseif char == "\t" then
      out[#out + 1] = "\\t"
    elseif code < 0x20 then
      out[#out + 1] = string.format("\\u%04x", code)
    else
      out[#out + 1] = char
    end
  end
  out[#out + 1] = '"'
  return table.concat(out)
end

local function encode_value(value)
  local kind = type(value)
  if kind == "nil" then
    return "null"
  elseif kind == "boolean" then
    return value and "true" or "false"
  elseif kind == "number" then
    if value ~= value or value == math.huge or value == -math.huge then
      return "null"
    end
    if math.floor(value) == value and math.abs(value) < 1e15 then
      return string.format("%d", value)
    end
    return string.format("%.6g", value)
  elseif kind == "string" then
    return encode_string(value)
  elseif kind == "table" then
    if value.__array or #value > 0 then
      local parts = {}
      for index = 1, #value do
        parts[#parts + 1] = encode_value(value[index])
      end
      return "[" .. table.concat(parts, ",") .. "]"
    end
    local parts = {}
    for key, item in pairs(value) do
      if key ~= "__array" and type(key) == "string" then
        parts[#parts + 1] = encode_string(key) .. ":" .. encode_value(item)
      end
    end
    return "{" .. table.concat(parts, ",") .. "}"
  end
  return "null"
end

function json.encode(value)
  return encode_value(value)
end

-- ---------------------------------------------------------------------------
--  Bridge files
-- ---------------------------------------------------------------------------

local separator = package.config:sub(1, 1)
local BRIDGE_DIR = os.getenv("JARVIS_BRIDGE_DIR")
if not BRIDGE_DIR or BRIDGE_DIR == "" then
  BRIDGE_DIR = (os.getenv("TEMP") or os.getenv("TMP") or ".") .. separator .. "AbletonBridgeMixer"
end
local COMMAND_FILE = BRIDGE_DIR .. separator .. "commands.json"
local STATE_FILE = BRIDGE_DIR .. separator .. "state.json"

safe(function()
  reaper.RecursiveCreateDirectory(BRIDGE_DIR, 0)
end)

local function read_file(path)
  local handle = io.open(path, "rb")
  if not handle then
    return nil
  end
  local text = handle:read("*a")
  handle:close()
  return text
end

local last_commands_text = nil
local last_state_text = nil
local seen = {}

-- ---------------------------------------------------------------------------
--  Value conversion
-- ---------------------------------------------------------------------------

local function volume_to_norm(volume)
  volume = tonumber(volume) or 0
  if volume <= 0 then
    return 0
  end
  local slider = safe(function()
    return reaper.DB2SLIDER(20 * math.log(volume, 10)) / 1000
  end, nil)
  if slider == nil then
    slider = volume
  end
  return clamp(slider, 0, 1)
end

local function norm_to_volume(amount)
  amount = clamp(tonumber(amount) or 0, 0, 1)
  if amount <= 0 then
    return 0
  end
  local db = safe(function()
    return reaper.SLIDER2DB(amount * 1000)
  end, nil)
  if db == nil then
    return amount
  end
  return 10 ^ (db / 20)
end

local function db_text(volume)
  volume = tonumber(volume) or 0
  if volume <= 0 then
    return "-inf dB"
  end
  return string.format("%.1f dB", 20 * math.log(volume, 10))
end

-- ---------------------------------------------------------------------------
--  Tracks, FX and command application
-- ---------------------------------------------------------------------------

local function track_at(index)
  if index < 0 then
    return nil
  end
  return reaper.GetTrack(0, index)
end

local function master_track()
  return reaper.GetMasterTrack(0)
end

local function receive_tracks()
  local result = {}
  local count = reaper.CountTracks(0)
  for index = 0, count - 1 do
    local track = reaper.GetTrack(0, index)
    local receives = safe(function()
      return reaper.GetTrackNumSends(track, -1)
    end, 0)
    if receives and receives > 0 then
      result[#result + 1] = track
    end
  end
  return result
end

local function set_fx_param(track, fx_index, param_index, value)
  if not track then
    return
  end
  local count = safe(function()
    return reaper.TrackFX_GetNumParams(track, fx_index)
  end, 0)
  if param_index < 0 or param_index >= count then
    return
  end
  safe(function()
    reaper.TrackFX_SetParamNormalized(
      track,
      fx_index,
      param_index,
      clamp(tonumber(value) or 0, 0, 1)
    )
  end)
end

local function apply_track_field(track, field, value)
  if not track then
    return
  end
  if field == "volume" then
    safe(function()
      reaper.SetMediaTrackInfo_Value(track, "D_VOL", norm_to_volume(value))
    end)
  elseif field == "pan" then
    safe(function()
      reaper.SetMediaTrackInfo_Value(track, "D_PAN", clamp(tonumber(value) or 0, -1, 1))
    end)
  elseif field == "mute" then
    safe(function()
      reaper.SetMediaTrackInfo_Value(track, "B_MUTE", value and 1 or 0)
    end)
  elseif field == "solo" then
    safe(function()
      reaper.SetMediaTrackInfo_Value(track, "I_SOLO", value and 1 or 0)
    end)
  elseif field == "arm" then
    safe(function()
      reaper.SetMediaTrackInfo_Value(track, "I_RECARM", value and 1 or 0)
    end)
  elseif field == "name" then
    safe(function()
      reaper.GetSetMediaTrackInfo_String(track, "P_NAME", tostring(value or ""), true)
    end)
  elseif field:sub(1, 7) == "param:" then
    local param = tonumber(field:sub(8)) or 0
    set_fx_param(track, 0, param, value)
  elseif field:sub(1, 7) == "device:" then
    local parts = {}
    for part in field:gmatch("[^:]+") do
      parts[#parts + 1] = part
    end
    if #parts == 4 and parts[3] == "param" then
      set_fx_param(track, tonumber(parts[2]) or 0, tonumber(parts[4]) or 0, value)
    end
  end
end

local function apply_target(key, target)
  if key == "transport" then
    if target.value == "start" then
      reaper.Main_OnCommand(1007, 0) -- Transport: Play
    else
      reaper.Main_OnCommand(1016, 0) -- Transport: Stop
    end
    return
  elseif key == "record" then
    local recording = reaper.GetPlayState() >= 4
    if truthy(target.value) ~= recording then
      reaper.Main_OnCommand(1013, 0) -- Transport: Record
    end
    return
  elseif key == "metronome" then
    local enabled = reaper.GetToggleCommandState(40364) == 1
    if truthy(target.value) ~= enabled then
      reaper.Main_OnCommand(40364, 0) -- Options: Toggle metronome
    end
    return
  elseif key == "tempo" then
    local tempo = tonumber(target.value) or 0
    if tempo > 0 then
      reaper.SetCurrentBPM(0, tempo, true)
    end
    return
  elseif key == "select_track" then
    local track = track_at(tonumber(target.value) or -1)
    if track then
      reaper.SetOnlyTrackSelected(track)
    end
    return
  elseif key:sub(1, 5) == "clip:" then
    -- REAPER has no session view; ignore clip commands.
    return
  end

  if key == "master" then
    local master = master_track()
    if target.volume then
      apply_track_field(master, "volume", target.volume.value)
    end
    if target.pan then
      apply_track_field(master, "pan", target.pan.value)
    end
    for field, entry in pairs(target) do
      if type(field) == "string" and type(entry) == "table" then
        if field:sub(1, 6) == "param:" then
          set_fx_param(master_track(), 0, tonumber(field:sub(7)) or 0, entry.value)
        elseif field:sub(1, 7) == "device:" then
          local parts = {}
          for part in field:gmatch("[^:]+") do
            parts[#parts + 1] = part
          end
          if #parts == 4 and parts[3] == "param" then
            set_fx_param(
              master_track(),
              tonumber(parts[2]) or 0,
              tonumber(parts[4]) or 0,
              entry.value
            )
          end
        end
      end
    end
    return
  end

  if key:sub(1, 7) == "return:" then
    local index = tonumber(key:sub(8)) or 0
    local track = receive_tracks()[index + 1]
    if not track then
      return
    end
    if target.volume then
      apply_track_field(track, "volume", target.volume.value)
    end
    if target.pan then
      apply_track_field(track, "pan", target.pan.value)
    end
    for field, entry in pairs(target) do
      if type(field) == "string" and type(entry) == "table" then
        if field:sub(1, 6) == "param:" then
          set_fx_param(track, 0, tonumber(field:sub(7)) or 0, entry.value)
        elseif field:sub(1, 7) == "device:" then
          local parts = {}
          for part in field:gmatch("[^:]+") do
            parts[#parts + 1] = part
          end
          if #parts == 4 and parts[3] == "param" then
            set_fx_param(track, tonumber(parts[2]) or 0, tonumber(parts[4]) or 0, entry.value)
          end
        end
      end
    end
    return
  end

  if key:sub(1, 6) == "track:" then
    local index = tonumber(key:sub(7)) or -1
    local track = track_at(index)
    for field, entry in pairs(target) do
      if type(field) == "string" and type(entry) == "table" then
        apply_track_field(track, field, entry.value)
      end
    end
  end
end

local function poll_commands()
  local text = read_file(COMMAND_FILE)
  if not text or text == last_commands_text then
    return
  end
  last_commands_text = text

  local ok, payload = pcall(json.decode, text)
  if not ok or type(payload) ~= "table" then
    return
  end

  for key, target in pairs(payload) do
    if type(key) == "string" and type(target) == "table" then
      if target.seq ~= nil then
        local sequence = tonumber(target.seq) or 0
        if sequence > (seen[key] or 0) then
          seen[key] = sequence
          safe(function()
            apply_target(key, target)
          end)
        end
      else
        for field, entry in pairs(target) do
          if type(field) == "string" and type(entry) == "table" and entry.seq ~= nil then
            local marker = key .. "|" .. field
            local sequence = tonumber(entry.seq) or 0
            if sequence > (seen[marker] or 0) then
              seen[marker] = sequence
              safe(function()
                apply_target(key, { [field] = entry })
              end)
            end
          end
        end
      end
    end
  end
end

-- ---------------------------------------------------------------------------
--  State (REAPER -> app)
-- ---------------------------------------------------------------------------

local function fx_device(track, fx_index)
  local _, name = safe(function()
    return reaper.TrackFX_GetFXName(track, fx_index, "")
  end, nil)
  if not name or name == "" then
    return nil
  end

  local count = safe(function()
    return reaper.TrackFX_GetNumParams(track, fx_index)
  end, 0)
  local params = { __array = true }
  for param = 0, math.min(count, MAX_PARAMS) - 1 do
    local _, param_name = safe(function()
      return reaper.TrackFX_GetParamName(track, fx_index, param, "")
    end, nil)
    if param_name and param_name ~= "" then
      local value = safe(function()
        return reaper.TrackFX_GetParamNormalized(track, fx_index, param)
      end, 0)
      local _, text = safe(function()
        return reaper.TrackFX_GetFormattedParamValue(track, fx_index, param, "")
      end, nil)
      value = clamp(tonumber(value) or 0, 0, 1)
      params[#params + 1] = {
        name = param_name,
        value = value,
        text = tostring(text or ""),
        min = 0,
        max = 1,
        raw = value,
      }
    end
  end
  return { name = name, params = params }
end

local function peak(track, channel)
  return clamp(safe(function()
    return reaper.Track_GetPeakInfo(track, channel)
  end, 0) or 0, 0, 1)
end

local function build_state()
  local track_count = reaper.CountTracks(0)
  local used = math.min(track_count, MAX_TRACKS)

  local tracks = { __array = true }
  local meters = { __array = true }
  for index = 0, used - 1 do
    local track = reaper.GetTrack(0, index)
    local _, name = safe(function()
      return reaper.GetSetMediaTrackInfo_String(track, "P_NAME", "", false)
    end, nil)
    if not name or name == "" then
      name = "Track " .. (index + 1)
    end

    local volume = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "D_VOL")
    end, 0)
    local pan = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "D_PAN")
    end, 0)
    local armed = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "I_RECARM")
    end, 0)
    local muted = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "B_MUTE")
    end, 0)
    local solo = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "I_SOLO")
    end, 0)

    local devices = { __array = true }
    local fx_count = math.min(
      safe(function()
        return reaper.TrackFX_GetCount(track)
      end, 0),
      MAX_EFFECTS
    )
    for fx_index = 0, fx_count - 1 do
      local device = fx_device(track, fx_index)
      if device then
        devices[#devices + 1] = device
      end
    end

    tracks[#tracks + 1] = {
      name = name,
      volume = volume_to_norm(volume),
      pan = clamp(pan, -1, 1),
      db = db_text(volume),
      armed = armed ~= 0,
      muted = muted ~= 0,
      solo = solo ~= 0,
      slots = { __array = true },
      devices = devices,
    }
    meters[#meters + 1] = { __array = true, peak(track, 0), peak(track, 1) }
  end

  local returns = { __array = true }
  for _, track in ipairs(receive_tracks()) do
    if #returns >= 2 then
      break
    end
    local volume = safe(function()
      return reaper.GetMediaTrackInfo_Value(track, "D_VOL")
    end, 0)
    returns[#returns + 1] = {
      volume = volume_to_norm(volume),
      db = db_text(volume),
    }
  end

  local master = master_track()
  local master_volume = safe(function()
    return reaper.GetMediaTrackInfo_Value(master, "D_VOL")
  end, 0)

  local selected = -1
  local selected_count = safe(function()
    return reaper.CountSelectedTracks(0)
  end, 0)
  if selected_count > 0 then
    local selected_track = reaper.GetSelectedTrack(0, 0)
    for index = 0, used - 1 do
      if reaper.GetTrack(0, index) == selected_track then
        selected = index
        break
      end
    end
  end

  local play_state = safe(function()
    return reaper.GetPlayState()
  end, 0)

  return {
    type = "mixer_state",
    daw = DAW_ID,
    script_build = SCRIPT_BUILD,
    tracks = tracks,
    returns = returns,
    master = {
      volume = volume_to_norm(master_volume),
      db = db_text(master_volume),
    },
    meters = meters,
    master_meter = { __array = true, peak(master, 0), peak(master, 1) },
    metronome = safe(function()
      return reaper.GetToggleCommandState(40364) == 1
    end, false),
    playing = (play_state % 2) == 1,
    record_mode = math.floor(play_state / 4) % 2 == 1,
    tempo = safe(function()
      return reaper.Master_GetTempo()
    end, 0),
    selected = selected,
  }
end

local function write_state(payload)
  local ok, text = pcall(json.encode, payload)
  if not ok or text == last_state_text then
    return
  end
  last_state_text = text

  -- Write to a side file first so the bridge never parses a half-written
  -- state.json. If the rename is refused (the bridge may hold the file open),
  -- fall back to a direct write; the bridge retries on the next poll.
  local temporary = STATE_FILE .. ".reaper.tmp"
  local handle = io.open(temporary, "wb")
  if handle then
    handle:write(text)
    handle:close()
    os.remove(STATE_FILE)
    if os.rename(temporary, STATE_FILE) then
      return
    end
    os.remove(temporary)
  end

  handle = io.open(STATE_FILE, "wb")
  if handle then
    handle:write(text)
    handle:close()
  end
end

-- ---------------------------------------------------------------------------
--  Main loop
-- ---------------------------------------------------------------------------

local last_state_at = 0
local error_reported = false

local function tick()
  local ok, err = pcall(function()
    poll_commands()
    local now = reaper.time_precise()
    if now - last_state_at >= STATE_INTERVAL then
      last_state_at = now
      write_state(build_state())
    end
  end)
  if not ok and not error_reported then
    error_reported = true
    safe(function()
      reaper.ShowConsoleMsg("JarvisBridge: " .. tostring(err) .. "\n")
    end)
  end
  reaper.defer(tick)
end

reaper.defer(tick)
