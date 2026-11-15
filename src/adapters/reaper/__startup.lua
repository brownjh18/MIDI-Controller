-- Loads the MIDI Controller companion script when REAPER starts.
-- The installer adds this file only when it is missing (or appends this
-- block to an existing __startup.lua), so other startup scripts keep working.

local separator = package.config:sub(1, 1)
local script_path = reaper.GetResourcePath()
  .. separator .. "Scripts"
  .. separator .. "JarvisBridge"
  .. separator .. "JarvisBridge.lua"

local handle = io.open(script_path, "rb")
if handle then
  handle:close()
  dofile(script_path)
end
