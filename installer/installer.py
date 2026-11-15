"""One-click setup for the MIDI Bridge on Windows.

Installs everything the phone controller needs on a laptop:

  * the bridge itself (a self-contained exe, no Python required),
  * the Ableton remote script, in Live's user library,
  * the REAPER companion script, in REAPER's Scripts folder,
  * a firewall rule for the phone connection,
  * a Start Menu shortcut and an entry that starts the bridge with Windows,
  * a running bridge using the virtual MIDI port "AbletonBridge".

The only manual step left is picking the control surface inside Live.
"""

import ctypes
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
import urllib.request
import zipfile
from tkinter import messagebox, ttk

APP_NAME = "MIDI Bridge"
INSTALL_DIR = os.environ.get(
    "MIDI_BRIDGE_INSTALL_DIR",
    os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "MidiBridge"),
)
BRIDGE_EXE = "MidiBridge.exe"
LAUNCHER = "launch_midibridge.ps1"
# Used when Program Files cannot be written (Windows sometimes keeps a handle
# on an old exe, so replacing it fails even with administrator rights).
FALLBACK_DIR = os.path.join(
    os.environ.get(
        "LOCALAPPDATA", os.path.join(os.path.expanduser("~"), "AppData", "Local")
    ),
    "MidiBridge",
)
PORT_NAME = "AbletonBridge"
PORT = 8765
FIREWALL_RULE = "MIDI Bridge (TCP 8765)"
FIREWALL_PROGRAM_RULE = "MIDI Bridge (program)"
SCRIPT_FOLDER = "AbletonBridgeMixer"
REAPER_PAYLOAD = "ReaperScripts"
LOOPMIDI_URL = "https://www.tobias-erichsen.de/wp-content/uploads/2020/01/loopMIDISetup_1_0_16_27.zip"
LOOPMIDI_PAGE = "https://www.tobias-erichsen.de/software/loopmidi.html"
DRIVER_DLLS = (
    os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"), "System32", "teVirtualMIDI64.dll"
    ),
    os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"), "System32", "teVirtualMIDI.dll"
    ),
)
# Studio One side: the device package lives under the Studio One install and the
# Control Link surface data lives in the per-user profile. Both must be in place
# before Studio One starts, or the Jarvis Bridge surface is never registered.
SURFACEDATA_NAME = "Jarvis Bridge.surfacedata"
STUDIOONE_DEVICE_FILES = (
    ("metainfo.xml", "metainfo.xml"),
    ("classfactory.xml", "classfactory.xml"),
    ("jarvisbridge.device", "JarvisBridge.device"),
    ("jarvisbridge.js", "jarvisbridge.js"),
    ("jarvisbridge.surface.xml", "JarvisBridge.surface.xml"),
    ("JarvisBridgeDevice.js", "JarvisBridgeDevice.js"),
    ("JarvisBridgeComponent.js", "JarvisBridgeComponent.js"),
    ("JarvisBridgeControls.surface.xml", "JarvisBridgeControls.surface.xml"),
    ("JarvisBridgeMappings.surface.xml", "JarvisBridgeMappings.surface.xml"),
    ("JarvisBridge.txt", "JarvisBridge.txt"),
    (os.path.join("skin", "skin.xml"), os.path.join("skin", "skin.xml")),
)
STUDIOONE_DEVICE_DIRS = ("devices", "Jarvis", "JarvisBridge")
# Studio One's surface talks to a loopMIDI port with this exact name.
LOOPMIDI_PORT = "loopMIDI Port"
LOOPMIDI_REG_PATH = r"Software\Tobias Erichsen\loopMIDI\Ports"
LOOPMIDI_SETUP_ARGS = ("/quiet", "/norestart")


# ----------------------------------------------------------------------
# Paths and Windows helpers
# ----------------------------------------------------------------------
class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_ulong),
        ("Data2", ctypes.c_ushort),
        ("Data3", ctypes.c_ushort),
        ("Data4", ctypes.c_ubyte * 8),
    ]


_FOLDERID_DOCUMENTS = _GUID(
    0xFDD39AD0,
    0x238F,
    0x46AF,
    (ctypes.c_ubyte * 8)(0xAD, 0xB4, 0x6C, 0x85, 0x48, 0x03, 0x69, 0xC7),
)


def documents_dir():
    """The real Documents folder (OneDrive may have redirected it)."""
    path = ctypes.c_wchar_p()
    result = ctypes.windll.shell32.SHGetKnownFolderPath(
        ctypes.byref(_FOLDERID_DOCUMENTS), 0, None, ctypes.byref(path)
    )
    if result != 0:
        return os.path.join(os.path.expanduser("~"), "Documents")
    try:
        return path.value
    finally:
        ctypes.windll.ole32.CoTaskMemFree(path)


def payload(*parts):
    """A file shipped inside this exe."""
    base = getattr(sys, "_MEIPASS", None)
    if base is None:
        base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "payload")
    return os.path.join(base, *parts)


def live_install_roots():
    """Every Ableton Live install folder Windows knows about."""
    roots = [
        os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Ableton"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "Ableton"),
        os.path.join(
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), "Ableton"
        ),
    ]
    found = []
    for root in roots:
        if not os.path.isdir(root):
            continue
        try:
            found.extend(
                os.path.join(root, name)
                for name in os.listdir(root)
                if name.lower().startswith("live")
            )
        except OSError:
            pass
    return found


def studioone_roots():
    """Every installed Studio One version (5, 6, 7, ...) under Program Files."""
    roots = []
    seen = set()
    for base in (
        os.environ.get("ProgramFiles", r"C:\Program Files"),
        os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
    ):
        presonus = os.path.join(base, "PreSonus")
        if not os.path.isdir(presonus):
            continue
        try:
            names = os.listdir(presonus)
        except OSError:
            continue
        for name in names:
            if not name.lower().startswith("studio one"):
                continue
            root = os.path.join(presonus, name)
            if root.lower() in seen:
                continue
            if os.path.isfile(os.path.join(root, "Studio One.exe")):
                seen.add(root.lower())
                roots.append(root)
    return roots


def studioone_profile_root(root):
    """C:\\Program Files\\PreSonus\\Studio One 6 -> %APPDATA%\\PreSonus\\Studio One 6"""
    return os.path.join(
        os.environ.get(
            "APPDATA", os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
        ),
        "PreSonus",
        os.path.basename(root),
    )


def studioone_surface_data_dir(root):
    return os.path.join(studioone_profile_root(root), "Surface Data[1]")


def loopmidi_exe():
    """Path to the loopMIDI tray app, when it is installed."""
    candidates = []
    for base in (
        os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        os.environ.get("ProgramFiles", r"C:\Program Files"),
        os.environ.get("LOCALAPPDATA", ""),
    ):
        if base:
            candidates.append(
                os.path.join(base, "Tobias Erichsen", "loopMIDI", "loopMIDI.exe")
            )
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    return ""


def process_running(image):
    """True when a process with this image name is running."""
    try:
        done = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq " + image, "/NH", "/FO", "CSV"],
            capture_output=True,
            text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError:
        return False
    return image.lower() in (done.stdout or "").lower()


class _MIDIOUTCAPSW(ctypes.Structure):
    _fields_ = [
        ("wMid", ctypes.c_ushort),
        ("wPid", ctypes.c_ushort),
        ("vDriverVersion", ctypes.c_uint),
        ("szPname", ctypes.c_wchar * 32),
        ("wTechnology", ctypes.c_ushort),
        ("wVoices", ctypes.c_ushort),
        ("wNotes", ctypes.c_ushort),
        ("wChannelMask", ctypes.c_ushort),
        ("dwSupport", ctypes.c_uint),
    ]


def midi_output_names():
    """Names of the MIDI outputs Windows currently exposes."""
    try:
        winmm = ctypes.WinDLL("winmm")
        winmm.midiOutGetNumDevs.restype = ctypes.c_uint
        names = []
        for index in range(winmm.midiOutGetNumDevs()):
            caps = _MIDIOUTCAPSW()
            if (
                winmm.midiOutGetDevCapsW(
                    index, ctypes.byref(caps), ctypes.sizeof(caps)
                )
                == 0
            ):
                names.append(caps.szPname)
        return names
    except Exception:
        return []


def is_admin():
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def relaunch_elevated():
    """Starts this same setup with the UAC prompt, keeping its arguments.

    Returns the ShellExecute result (>32 means it started).
    """
    if getattr(sys, "frozen", False):
        target = sys.executable
        arguments = sys.argv[1:]
    else:
        target = sys.executable
        arguments = [os.path.abspath(__file__)] + sys.argv[1:]
    params = subprocess.list2cmdline(arguments) if arguments else None
    return ctypes.windll.shell32.ShellExecuteW(None, "runas", target, params, None, 1)


def port_open(port=PORT):
    with socket.socket() as probe:
        probe.settimeout(0.4)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def studioone_running():
    """True when Studio One is currently running."""
    return process_running("Studio One.exe")


def run(command):
    """Runs a console command quietly; returns (ok, output)."""
    try:
        done = subprocess.run(
            command,
            capture_output=True,
            text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as error:
        return False, str(error)
    return done.returncode == 0, (done.stdout or "") + (done.stderr or "")


def make_shortcut(path, target, working_dir, minimized=True, arguments=""):
    window_style = 7 if minimized else 1
    script = (
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut('%s');"
        "$s.TargetPath = '%s';"
        "$s.Arguments = '%s';"
        "$s.WorkingDirectory = '%s';"
        "$s.WindowStyle = %d;"
        "$s.Description = 'MIDI Bridge';"
        "$s.Save()" % (path, target, arguments, working_dir, window_style)
    )
    ok, _ = run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script])
    return ok and os.path.isfile(path)


def start_bridge(exe):
    env = dict(os.environ)
    env["MIDI_OUTPUT_PORT"] = PORT_NAME
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = 6  # minimised: running, but out of the way
    subprocess.Popen([exe], env=env, startupinfo=info, close_fds=True)


def shorten(text, limit=64):
    """Trims a long path for the checklist, keeping its meaningful tail."""
    text = str(text)
    if len(text) <= limit:
        return text
    return "\u2026" + text[-(limit - 1):]


# ----------------------------------------------------------------------
# Install steps
# ----------------------------------------------------------------------
def _copy_with_retry(source, target, attempts=3):
    """Copies a file, retrying around Windows file locks."""
    last_error = None
    for _ in range(attempts):
        try:
            shutil.copy2(source, target)
            return True, None
        except OSError as error:
            last_error = error
            # A stale copy may be what is holding the lock; clear it if we can.
            try:
                os.remove(target)
            except OSError:
                pass
            time.sleep(1.0)
    return False, last_error


def step_copy_launcher(directory, log):
    """Drops the newest-build launcher next to the installed bridge."""
    source = payload(LAUNCHER)
    if not os.path.isfile(source):
        # Older payloads shipped the file under its source name.
        source = payload("launcher.ps1")
    if not os.path.isfile(source):
        log("Launcher was not bundled - skipped.")
        return
    try:
        shutil.copy2(source, os.path.join(directory, LAUNCHER))
        log("Launcher installed next to the bridge.")
    except OSError as error:
        log("Launcher skipped (%s)" % error)


def step_copy_bridge(log):
    """Installs the bridge exe, falling back to a user-writable folder.

    Program Files is sometimes protected: Windows keeps a handle on an old exe
    even after its process exits, so replacing it fails with Access denied.
    In that case the bridge goes to %LOCALAPPDATA%\\MidiBridge instead, and the
    shortcuts and the running process use that copy.
    """
    source = payload(BRIDGE_EXE)
    for directory in (INSTALL_DIR, FALLBACK_DIR):
        target = os.path.join(directory, BRIDGE_EXE)
        try:
            os.makedirs(directory, exist_ok=True)
        except OSError as error:
            log("Cannot create %s (%s)" % (shorten(directory), error))
            continue
        ok, error = _copy_with_retry(source, target)
        if not ok:
            log("Could not write %s (%s)" % (shorten(target), error))
            continue
        if directory == FALLBACK_DIR:
            log("Program Files is locked - installed to %s" % target)
        else:
            log("Bridge installed to %s" % target)
        step_copy_launcher(directory, log)
        return target
    raise RuntimeError("the bridge could not be copied to any writable folder")


def step_copy_script(log):
    """Drops the remote script where every Live version looks for it.

    Two places get the script:

    * Documents\\Ableton\\User Library\\MIDI Remote Scripts - the standard
      location, and the one that survives Live reinstalls;
    * every installed Live version's own Resources\\MIDI Remote Scripts
      folder, so even versions with User-Library scanning disabled, or
      oddities with OneDrive-redirected documents, still pick it up the
      moment Live restarts.
    """
    source = payload(SCRIPT_FOLDER)

    library = os.path.join(
        documents_dir(), "Ableton", "User Library", "MIDI Remote Scripts"
    )
    target = os.path.join(library, SCRIPT_FOLDER)
    os.makedirs(target, exist_ok=True)
    shutil.copy2(
        os.path.join(source, "__init__.py"), os.path.join(target, "__init__.py")
    )
    # A stale cache stops Live from noticing a replaced script.
    shutil.rmtree(os.path.join(target, "__pycache__"), ignore_errors=True)
    log("Ableton script installed to %s" % target)

    installed_into = []
    for live in live_install_roots():
        for scripts in (
            os.path.join(live, "Program", "Resources", "MIDI Remote Scripts"),
            os.path.join(live, "Resources", "MIDI Remote Scripts"),
        ):
            if not os.path.isdir(scripts):
                continue
            destination = os.path.join(scripts, SCRIPT_FOLDER)
            try:
                os.makedirs(destination, exist_ok=True)
                shutil.copy2(
                    os.path.join(source, "__init__.py"),
                    os.path.join(destination, "__init__.py"),
                )
                shutil.rmtree(
                    os.path.join(destination, "__pycache__"), ignore_errors=True
                )
                installed_into.append(destination)
            except OSError as error:
                log("Could not write to %s (%s)" % (shorten(destination), error))
    if installed_into:
        log(
            "Copied into %d Live installation(s): %s"
            % (len(installed_into), "; ".join(shorten(p, 40) for p in installed_into))
        )
    else:
        log("No extra Live install folders found (User Library copy is enough).")
    return target


def step_copy_reaper_script(log):
    """Installs the REAPER companion script and its startup loader."""
    source = payload(REAPER_PAYLOAD)
    if not os.path.isdir(source):
        log("REAPER script was not bundled - skipped.")
        return None
    reaper_root = os.path.join(os.environ.get("APPDATA", ""), "REAPER")
    if not os.path.isdir(reaper_root):
        log("REAPER was not found - skipped.")
        return None
    scripts = os.path.join(reaper_root, "Scripts")
    target = os.path.join(scripts, "JarvisBridge")
    os.makedirs(target, exist_ok=True)
    shutil.copy2(
        os.path.join(source, "JarvisBridge.lua"),
        os.path.join(target, "JarvisBridge.lua"),
    )

    loader = (
        "-- Loads the MIDI Controller companion script when REAPER starts.\n"
        "local separator = package.config:sub(1, 1)\n"
        "local script_path = reaper.GetResourcePath() .. separator .. \"Scripts\""
        " .. separator .. \"JarvisBridge\" .. separator .. \"JarvisBridge.lua\"\n"
        "local handle = io.open(script_path, \"rb\")\n"
        "if handle then\n"
        "  handle:close()\n"
        "  dofile(script_path)\n"
        "end\n"
    )
    startup = os.path.join(scripts, "__startup.lua")
    try:
        existing = ""
        if os.path.isfile(startup):
            with open(startup, "r", encoding="utf-8", errors="replace") as handle:
                existing = handle.read()
        if "JarvisBridge" not in existing:
            with open(startup, "a", encoding="utf-8") as handle:
                if existing and not existing.endswith("\n"):
                    handle.write("\n")
                handle.write("\n" + loader)
            log("REAPER startup loader added.")
    except OSError as error:
        log("REAPER startup loader skipped (%s)" % error)

    log("REAPER script installed to %s" % target)
    return target


def step_copy_studioone_script(log):
    """Installs the Jarvis Bridge device package into every Studio One version.

    Studio One discovers control surfaces by scanning
    ``<install>\\devices\\<vendor>\\<device>`` at startup, so the package must
    live under ``devices\\Jarvis\\JarvisBridge`` - not in ``Scripts``. Every
    file the device definition references (both surface XMLs, the component
    and device scripts) has to be present or Studio One silently ignores it.
    """
    source = payload("StudioOne")
    if not os.path.isdir(source):
        log("Studio One package was not bundled - skipped.")
        return None
    roots = studioone_roots()
    if not roots:
        log("Studio One was not found - skipped (install it, then run setup again).")
        return None

    installed = []
    for root in roots:
        target = os.path.join(root, *STUDIOONE_DEVICE_DIRS)
        try:
            os.makedirs(target, exist_ok=True)
            for source_name, target_name in STUDIOONE_DEVICE_FILES:
                src_path = os.path.join(source, source_name)
                if not os.path.isfile(src_path):
                    continue
                dst_path = os.path.join(target, target_name)
                parent = os.path.dirname(dst_path)
                if parent:
                    os.makedirs(parent, exist_ok=True)
                shutil.copy2(src_path, dst_path)
        except OSError as error:
            log("Could not write the Studio One device to %s (%s)" % (target, error))
            continue
        installed.append(target)
        log("Studio One device installed to %s" % target)

    if not installed:
        return False
    return installed[0]


def step_install_studioone_surfacdata(log):
    """Installs the Studio One Control Link surface data for the bridge.

    The surfacedata file carries the surface associations Studio One uses to
    fill the generic parameter strips (titles + values) of the focused plugin.
    Without it the Control Link fill stays empty and the app has no device
    parameters to show. Studio One keeps one copy per installed version.
    """
    source = payload("StudioOne", SURFACEDATA_NAME)
    if not os.path.isfile(source):
        log("Studio One Control Link data was not bundled - skipped.")
        return False
    roots = studioone_roots()
    if not roots:
        log("Studio One was not found - Control Link data skipped.")
        return None

    installed = False
    for root in roots:
        target_dir = studioone_surface_data_dir(root)
        try:
            os.makedirs(target_dir, exist_ok=True)
            shutil.copy2(source, os.path.join(target_dir, SURFACEDATA_NAME))
            log("Studio One Control Link data installed to %s" % target_dir)
            installed = True
        except OSError as error:
            log("Studio One Control Link data skipped for %s (%s)" % (root, error))
    return True if installed else False


def step_close_studioone(log):
    """Closes Studio One before its device and surface files are replaced.

    Returns ``None`` when Studio One is not installed, ``"not-running"`` when
    it was already closed, ``"closed"`` when it was running and closed, and
    ``False`` when it refused to close.
    """
    if not studioone_roots():
        log("Studio One is not installed - skipped.")
        return None
    if not studioone_running():
        log("Studio One is not running.")
        return "not-running"
    log("Closing Studio One so its settings are not overwritten...")
    run(["taskkill", "/IM", "Studio One.exe"])
    for _ in range(40):
        if not studioone_running():
            log("Studio One closed.")
            return "closed"
        time.sleep(0.5)
    log("Studio One is still open - close it and run setup again for the device data.")
    return False


def step_reopen_studioone(log):
    """Reopens Studio One (as the normal user) so it scans the new device."""
    roots = studioone_roots()
    if not roots:
        return None
    if studioone_running():
        return True
    exe = os.path.join(roots[0], "Studio One.exe")
    try:
        # The setup runs elevated; Explorer launches Studio One back at the
        # user's normal integrity level instead of as administrator.
        subprocess.Popen(["explorer.exe", exe])
    except OSError as error:
        log("Could not reopen Studio One (%s)" % error)
        return False
    for _ in range(60):
        if studioone_running():
            log("Studio One restarted with Jarvis Bridge.")
            return True
        time.sleep(0.5)
    log("Studio One did not come back up - open it when you are ready.")
    return False


def _start_loopmidi(exe):
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = 6  # minimised to the tray
    subprocess.Popen([exe], startupinfo=info, close_fds=True)


def _wait_for_loopmidi_port(seconds=20):
    wanted = LOOPMIDI_PORT.lower()
    for _ in range(seconds * 2):
        if wanted in [name.lower() for name in midi_output_names()]:
            return True
        time.sleep(0.5)
    return False


def step_ensure_loopmidi(log):
    """Makes sure loopMIDI hosts the port Studio One talks to.

    loopMIDI keeps its port list in the registry and only materialises the
    ports while its tray app is running. Adding the value and starting the app
    is what makes ``loopMIDI Port`` exist for the Jarvis Bridge surface.
    """
    exe = loopmidi_exe()
    if not exe:
        log("loopMIDI is not installed - port setup skipped.")
        return None

    try:
        import winreg

        key = winreg.CreateKeyEx(
            winreg.HKEY_CURRENT_USER, LOOPMIDI_REG_PATH, 0, winreg.KEY_SET_VALUE
        )
        winreg.SetValueEx(key, LOOPMIDI_PORT, 0, winreg.REG_DWORD, 1)
        winreg.CloseKey(key)
        log("loopMIDI port '%s' configured." % LOOPMIDI_PORT)
    except OSError as error:
        log("Could not configure the loopMIDI port (%s)" % error)

    already_running = process_running("loopMIDI.exe")
    if not already_running:
        try:
            _start_loopmidi(exe)
            log("loopMIDI started.")
        except OSError as error:
            log("Could not start loopMIDI (%s)" % error)
            return False

    if _wait_for_loopmidi_port():
        log("MIDI port '%s' is available." % LOOPMIDI_PORT)
        return True

    if already_running:
        # loopMIDI only reads its port list at startup, so an already-running
        # instance will not see the value we just wrote until it restarts.
        log("Restarting loopMIDI so it picks up the new port...")
        run(["taskkill", "/IM", "loopMIDI.exe", "/F"])
        time.sleep(1.0)
        try:
            _start_loopmidi(exe)
        except OSError as error:
            log("Could not restart loopMIDI (%s)" % error)
            return False
        if _wait_for_loopmidi_port():
            log("MIDI port '%s' is available." % LOOPMIDI_PORT)
            return True

    log(
        "The '%s' port is not visible yet - restart loopMIDI if Studio One "
        "cannot see it." % LOOPMIDI_PORT
    )
    return False


def step_loopmidi_startup(log):
    """Starts loopMIDI at sign-in so its port exists before Studio One boots."""
    exe = loopmidi_exe()
    if not exe:
        return None
    startup = os.path.join(
        os.environ.get("APPDATA", ""),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
    )
    if not os.path.isdir(startup):
        return None
    try:
        if any(
            name.lower().endswith(".lnk") and "loopmidi" in name.lower()
            for name in os.listdir(startup)
        ):
            log("loopMIDI already starts with Windows.")
            return True
    except OSError:
        pass
    ok = make_shortcut(
        os.path.join(startup, "loopMIDI.lnk"), exe, os.path.dirname(exe)
    )
    if ok:
        log("loopMIDI will start with Windows.")
    return ok


def step_firewall(log, exe=None):
    if not is_admin():
        log("Skipped the firewall rule (needs administrator).")
        return False
    # Allow every Windows network profile. A USB-tethered iPhone often shows
    # up as an unidentified/Public network, and a Private-only rule silently
    # blocks the app even though the bridge is listening on 0.0.0.0.
    run(["netsh", "advfirewall", "firewall", "delete", "rule", "name=" + FIREWALL_RULE])
    ok, output = run(
        [
            "netsh",
            "advfirewall",
            "firewall",
            "add",
            "rule",
            "name=" + FIREWALL_RULE,
            "dir=in",
            "action=allow",
            "protocol=TCP",
            "localport=" + str(PORT),
            "profile=any",
        ]
    )
    if exe and os.path.isfile(exe):
        # Also allow the program itself, so Windows never shows its own prompt.
        run(
            [
                "netsh",
                "advfirewall",
                "firewall",
                "delete",
                "rule",
                "name=" + FIREWALL_PROGRAM_RULE,
            ]
        )
        run(
            [
                "netsh",
                "advfirewall",
                "firewall",
                "add",
                "rule",
                "name=" + FIREWALL_PROGRAM_RULE,
                "dir=in",
                "action=allow",
                "program=" + exe,
                "profile=any",
            ]
        )
    if ok:
        log("Firewall open for the phone on port %d (all network profiles)." % PORT)
    else:
        log("Firewall rule failed: %s" % output.strip()[:200])
    return ok


def _launch_target(exe):
    """Shortcut target: the launcher when present, else the bridge itself."""
    launcher = os.path.join(os.path.dirname(exe), LAUNCHER)
    if os.path.isfile(launcher):
        powershell = os.path.join(
            os.environ.get("SystemRoot", r"C:\Windows"),
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
        )
        arguments = (
            '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%s"'
            % launcher
        )
        return powershell, arguments
    return exe, ""


def step_shortcuts(exe, log):
    target, arguments = _launch_target(exe)
    working_dir = os.path.dirname(exe)
    start_menu = os.path.join(
        os.environ.get("ProgramData", r"C:\ProgramData"),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
    )
    menu_ok = make_shortcut(
        os.path.join(start_menu, APP_NAME + ".lnk"),
        target,
        working_dir,
        arguments=arguments,
    )
    if menu_ok:
        log("Start Menu shortcut created.")
    else:
        log("Start Menu shortcut skipped (needs administrator).")

    startup_ok = False
    startup = os.path.join(
        os.environ.get("APPDATA", ""),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
    )
    if os.path.isdir(startup):
        startup_ok = make_shortcut(
            os.path.join(startup, APP_NAME + ".lnk"),
            target,
            working_dir,
            arguments=arguments,
        )
        if startup_ok:
            log("Bridge will start with Windows.")
    return menu_ok, startup_ok


def stop_old_bridge(log):
    """Closes a bridge from an earlier copy so the installed one can take over."""
    running = process_running(BRIDGE_EXE)
    if not running and not port_open():
        return True
    log("An older bridge is running - restarting it from the installed copy.")
    run(["taskkill", "/IM", BRIDGE_EXE, "/F"])
    for _ in range(20):
        if not process_running(BRIDGE_EXE) and not port_open():
            return True
        time.sleep(0.5)
    return False


def step_start(exe, log):
    if not stop_old_bridge(log):
        log("Port %d is still held by another program - left it alone." % PORT)
        return True
    start_bridge(exe)
    for _ in range(40):
        time.sleep(0.5)
        if port_open():
            log("Bridge started and listening on port %d." % PORT)
            return True
    log("The bridge did not answer on port %d yet - check the log window." % PORT)
    return False


def driver_installed():
    return any(os.path.isfile(path) for path in DRIVER_DLLS)


def ensure_midi_driver(log):
    """Installs loopMIDI's virtual MIDI driver when the laptop has none.

    The bridge creates the "AbletonBridge" port itself through that driver, and
    Studio One needs the loopMIDI tray app for its "loopMIDI Port", so this is
    the only third-party piece the setup needs.
    """
    if driver_installed() and loopmidi_exe():
        log("Virtual MIDI driver already installed.")
        return True
    if driver_installed():
        log("Virtual MIDI driver found - installing the loopMIDI app...")
    else:
        log("Installing the virtual MIDI driver (loopMIDI)...")

    work = tempfile.mkdtemp(prefix="midibridge-driver-")
    try:
        archive = payload("loopMIDISetup.zip")
        if not os.path.isfile(archive):
            archive = os.path.join(work, "loopMIDISetup.zip")
            urllib.request.urlretrieve(LOOPMIDI_URL, archive)
        with zipfile.ZipFile(archive) as package:
            package.extractall(work)

        setup_exe = ""
        for root, _dirs, files in os.walk(work):
            for name in files:
                if name.lower().endswith(".exe"):
                    setup_exe = os.path.join(root, name)
                    break
            if setup_exe:
                break
        if not setup_exe:
            log("The driver package did not contain an installer.")
            return False

        # loopMIDI ships a WiX bundle: /quiet is its silent switch.
        subprocess.run([setup_exe, *LOOPMIDI_SETUP_ARGS], check=False)
        for _ in range(60):
            if driver_installed() and loopmidi_exe():
                log("Virtual MIDI driver installed.")
                return True
            time.sleep(1)
        if driver_installed():
            log("The driver is installed; loopMIDI itself may need a manual start.")
            return True
        log("The driver has not appeared yet - a reboot may be required.")
        return False
    except Exception as error:
        log("Driver installation failed: %s" % error)
        log("You can install it by hand: %s" % LOOPMIDI_PAGE)
        return False
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ----------------------------------------------------------------------
# Window
# ----------------------------------------------------------------------
class Setup(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title(APP_NAME + " Setup")
        self.geometry("780x720")
        self.minsize(700, 640)
        self.configure(bg="#14161a")
        self.busy = False
        self.checklist = []

        style = ttk.Style(self)
        style.theme_use("clam")

        # The clam theme paints its own pale buttons; restyle them for the
        # dark window so the labels stay readable in every state.
        style.configure(
            "TButton",
            background="#252b36",
            foreground="#e7ecf3",
            bordercolor="#3c4553",
            lightcolor="#252b36",
            darkcolor="#252b36",
            focuscolor="#252b36",
            relief="flat",
            padding=(14, 7),
            font=("Segoe UI", 9),
        )
        style.map(
            "TButton",
            background=[("pressed", "#1b212b"), ("active", "#303846")],
            foreground=[("disabled", "#6c7686"), ("active", "#ffffff")],
            bordercolor=[("active", "#4d5869")],
        )
        style.configure(
            "Install.TButton",
            background="#2f6fed",
            foreground="#ffffff",
            bordercolor="#2f6fed",
            lightcolor="#2f6fed",
            darkcolor="#2f6fed",
            font=("Segoe UI", 11, "bold"),
            padding=(20, 10),
        )
        style.map(
            "Install.TButton",
            background=[
                ("disabled", "#2c3d5c"),
                ("pressed", "#2459c4"),
                ("active", "#3f7dff"),
            ],
            foreground=[("disabled", "#8fa3c0"), ("active", "#ffffff")],
            bordercolor=[("active", "#3f7dff")],
        )
        style.configure(
            "TProgressbar",
            background="#2f6fed",
            troughcolor="#1b2029",
            bordercolor="#1b2029",
            lightcolor="#2f6fed",
            darkcolor="#2f6fed",
        )

        # The action bar is packed first, anchored to the bottom: whatever the
        # checklist below the log adds, the buttons keep their room.
        bar = tk.Frame(self, bg="#14161a")
        bar.pack(side="bottom", fill="x", padx=24, pady=(0, 18))
        self.bar = bar

        self.progress = ttk.Progressbar(bar, mode="indeterminate", length=180)
        self.progress.pack(side="left")

        self.install_button = ttk.Button(
            bar, text="Install", style="Install.TButton", command=self.install
        )
        self.install_button.pack(side="right")
        self.close_button = ttk.Button(bar, text="Close", command=self.destroy)
        self.close_button.pack(side="right", padx=(0, 10))

        head = tk.Frame(self, bg="#14161a")
        head.pack(side="top", fill="x", padx=24, pady=(22, 8))
        tk.Label(
            head,
            text="MIDI Bridge",
            bg="#14161a",
            fg="#f2f5f9",
            font=("Segoe UI", 22, "bold"),
        ).pack(anchor="w")
        tk.Label(
            head,
            text="Lets the controller app on your phone drive Ableton Live and Studio One over Wi-Fi.",
            bg="#14161a",
            fg="#8d97a6",
            font=("Segoe UI", 10),
        ).pack(anchor="w", pady=(4, 0))

        status = tk.Frame(self, bg="#14161a")
        status.pack(side="top", fill="x", padx=24, pady=(10, 0))
        self.driver_label = tk.Label(
            status, text="", bg="#14161a", font=("Segoe UI", 9, "bold")
        )
        self.driver_label.pack(side="left")
        ttk.Button(status, text="Install MIDI driver", command=self.install_driver).pack(
            side="right"
        )
        ttk.Button(status, text="Check again", command=self.refresh_driver).pack(
            side="right", padx=(0, 8)
        )
        if not is_admin():
            ttk.Button(
                status,
                text="Restart as administrator",
                command=self.relaunch_admin,
            ).pack(side="right", padx=(0, 8))

        # Filled in when the install finishes: one line per thing that was set up.
        self.checklist_frame = tk.Frame(self, bg="#0d0f12")

        self.log_view = tk.Text(
            self,
            bg="#0d0f12",
            fg="#c7d0dc",
            insertbackground="#c7d0dc",
            font=("Consolas", 9),
            relief="flat",
            padx=14,
            pady=12,
            wrap="word",
            height=7,
        )
        self.log_view.pack(side="top", fill="both", expand=True, padx=24, pady=10)
        self.log_view.configure(state="disabled")

        self.log("Ready. Everything is installed automatically.")
        self.refresh_driver()
        if not is_admin():
            self.log(
                "Not running as administrator: the firewall rule and the "
                "Program Files install will be skipped."
            )
        if "--auto" in sys.argv:
            self.after(600, self.install)

    # -- helpers -------------------------------------------------------
    def refresh_driver(self):
        if driver_installed():
            self.driver_label.configure(
                text="MIDI driver: installed", fg="#5bd08a"
            )
        else:
            self.driver_label.configure(
                text="MIDI driver: not installed - the setup will add it", fg="#e2705f"
            )

    def relaunch_admin(self):
        """Same exe, this time with the UAC prompt, so every step can run."""
        if relaunch_elevated() > 32:
            self.destroy()

    def install_driver(self):
        """Manual button: same step the install runs, on demand."""
        if self.busy:
            return
        self.busy = True
        self.install_button.configure(state="disabled")
        self.progress.start(12)
        threading.Thread(target=self._driver_worker, daemon=True).start()

    def _driver_worker(self):
        try:
            ensure_midi_driver(self.log)
        except Exception as error:
            self.log("Driver installation failed: %s" % error)
        finally:
            self.after(0, self.finished)

    def open_driver(self):
        os.startfile(LOOPMIDI_PAGE)

    def log(self, message):
        self.log_view.configure(state="normal")
        self.log_view.insert("end", message + "\n")
        self.log_view.see("end")
        self.log_view.configure(state="disabled")
        self.update_idletasks()

    def install(self):
        if self.busy:
            return
        self.busy = True
        self.clear_checklist()
        self.install_button.configure(state="disabled")
        self.progress.start(12)
        threading.Thread(target=self.worker, daemon=True).start()

    def worker(self):
        results = []
        try:
            self.log("")
            driver_ok = ensure_midi_driver(self.log)
            results.append(
                (
                    "Virtual MIDI driver",
                    "installed (loopMIDI)" if driver_ok else "could not be installed",
                    driver_ok,
                )
            )

            # loopMIDI's tray app hosts the port Studio One talks to. Configure
            # and start it before Studio One is touched.
            loopmidi_ok = step_ensure_loopmidi(self.log)
            if loopmidi_ok is None:
                loopmidi_detail = "not installed - skipped"
            elif loopmidi_ok:
                loopmidi_detail = "'%s' ready" % LOOPMIDI_PORT
            else:
                loopmidi_detail = "not visible yet"
            results.append(
                ("loopMIDI port", loopmidi_detail, loopmidi_ok is not False)
            )

            # Stop the old bridge first: a running exe keeps a lock that makes
            # replacing it fail on Windows.
            stop_old_bridge(self.log)

            exe = step_copy_bridge(self.log)
            results.append(("Bridge program", shorten(exe), True))

            try:
                script = step_copy_script(self.log)
                results.append(("Ableton remote script", shorten(script), True))
            except OSError as error:
                self.log("Ableton script could not be installed (%s)" % error)
                results.append(("Ableton remote script", "could not be installed", False))

            try:
                reaper_script = step_copy_reaper_script(self.log)
            except OSError as error:
                self.log("REAPER script could not be installed (%s)" % error)
                reaper_script = False
            if reaper_script is False:
                results.append(("REAPER script", "could not be installed", False))
            else:
                results.append(
                    (
                        "REAPER script",
                        shorten(reaper_script)
                        if reaper_script
                        else "REAPER not installed - skipped",
                        True,
                    )
                )

            # Studio One writes its surface settings on exit, so close it before
            # replacing the device package and Control Link data.
            studioone_closed = step_close_studioone(self.log)

            studioone_script = step_copy_studioone_script(self.log)
            if studioone_script is None:
                studioone_detail, studioone_ok = (
                    "Studio One not installed - skipped",
                    True,
                )
            elif studioone_script is False:
                studioone_detail, studioone_ok = "could not be installed", False
            else:
                studioone_detail, studioone_ok = shorten(studioone_script), True
            results.append(("Studio One device", studioone_detail, studioone_ok))

            surfacedata_ok = step_install_studioone_surfacdata(self.log)
            if surfacedata_ok is None:
                surfacedata_detail, surfacedata_ok = (
                    "not needed - skipped",
                    True,
                )
            elif surfacedata_ok:
                surfacedata_detail, surfacedata_ok = "installed", True
            else:
                surfacedata_detail, surfacedata_ok = "could not be installed", False
            results.append(
                (
                    "Studio One Control Link data",
                    surfacedata_detail,
                    surfacedata_ok,
                )
            )

            if studioone_closed == "closed":
                if step_reopen_studioone(self.log):
                    restart_detail, restart_ok = "restarted", True
                else:
                    restart_detail, restart_ok = "open Studio One when ready", True
            elif studioone_closed == "not-running":
                restart_detail, restart_ok = "will load on next launch", True
            elif studioone_closed is None:
                restart_detail, restart_ok = "Studio One not installed - skipped", True
            else:
                restart_detail, restart_ok = "close and reopen Studio One", False
            results.append(("Studio One restart", restart_detail, restart_ok))

            firewall_ok = step_firewall(self.log, exe)
            results.append(
                (
                    "Firewall",
                    "port %d open on all networks" % PORT
                    if firewall_ok
                    else "skipped - needs administrator",
                    firewall_ok,
                )
            )

            menu_ok, startup_ok = step_shortcuts(exe, self.log)
            results.append(("Start Menu shortcut", APP_NAME, menu_ok))
            results.append(("Starts with Windows", "bridge runs at sign-in", startup_ok))

            loopmidi_startup = step_loopmidi_startup(self.log)
            if loopmidi_startup is not None:
                results.append(
                    ("loopMIDI at sign-in", "starts with Windows", loopmidi_startup)
                )

            running_ok = step_start(exe, self.log)
            results.append(
                (
                    "Bridge running",
                    "listening on port %d" % PORT
                    if running_ok
                    else "not answering yet",
                    running_ok,
                )
            )
        except Exception as error:  # keep the window usable on any failure
            self.log("Failed: %s" % error)
            results.append(("Setup", "failed: %s" % error, False))
        self.checklist = results
        self.after(0, self.finished)

    def finished(self):
        self.busy = False
        self.progress.stop()
        self.install_button.configure(state="normal", text="Run again")
        self.refresh_driver()
        self.show_checklist()

    # -- checklist -----------------------------------------------------
    def clear_checklist(self):
        for child in self.checklist_frame.winfo_children():
            child.destroy()
        self.checklist_frame.pack_forget()
        self.checklist = []

    def show_checklist(self):
        for child in self.checklist_frame.winfo_children():
            child.destroy()

        items = self.checklist
        if not items:
            return

        failures = [item for item in items if not item[2]]
        header = "Everything is installed" if not failures else "Installed with warnings"
        tk.Label(
            self.checklist_frame,
            text=header,
            bg="#0d0f12",
            fg="#5bd08a" if not failures else "#e2b25f",
            font=("Segoe UI", 11, "bold"),
            anchor="w",
        ).pack(fill="x", padx=14, pady=(12, 2))

        if failures:
            tk.Label(
                self.checklist_frame,
                text="Review the log above for the crossed-out items.",
                bg="#0d0f12",
                fg="#95897a",
                font=("Segoe UI", 8),
                anchor="w",
            ).pack(fill="x", padx=14, pady=(0, 6))
        else:
            tk.Label(
                self.checklist_frame,
                text="",
                bg="#0d0f12",
                height=1,
            ).pack(fill="x")

        for label, detail, ok in items:
            row = tk.Frame(self.checklist_frame, bg="#0d0f12")
            row.pack(fill="x", padx=14, pady=1)
            tk.Label(
                row,
                text="\u2713" if ok else "\u2717",
                bg="#0d0f12",
                fg="#5bd08a" if ok else "#e2705f",
                font=("Segoe UI", 11, "bold"),
                width=2,
            ).pack(side="left")
            tk.Label(
                row,
                text=label,
                bg="#0d0f12",
                fg="#e7ecf3",
                font=("Segoe UI", 9, "bold"),
                width=22,
                anchor="w",
            ).pack(side="left")
            tk.Label(
                row,
                text=detail,
                bg="#0d0f12",
                fg="#8d97a6",
                font=("Segoe UI", 9),
                anchor="w",
            ).pack(side="left", fill="x", expand=True)

        turn = tk.Frame(self.checklist_frame, bg="#1e1a10")
        turn.pack(fill="x", padx=8, pady=(12, 10))
        tk.Label(
            turn,
            text="Final step, inside your DAW",
            bg="#1e1a10",
            fg="#e2b25f",
            font=("Segoe UI", 9, "bold"),
            anchor="w",
        ).pack(fill="x", padx=8, pady=(8, 2))
        for line in (
            "Ableton Live - Preferences > Link, Tempo & MIDI",
            "  Control Surface:  AbletonBridgeMixer",
            "  Input / Output:   AbletonBridge",
            "Studio One - Options > External Devices > Add Device",
            "  Jarvis Bridge (Surface)",
            "  Receive From / Send To:  loopMIDI Port",
            "Restart the DAW after changing these settings.",
        ):
            tk.Label(
                turn,
                text=line,
                bg="#1e1a10",
                fg="#d8c9a6",
                font=("Consolas", 9),
                anchor="w",
            ).pack(fill="x", padx=8)
        tk.Label(
            turn,
            text="Then open the app on your phone - it finds the bridge by itself.",
            bg="#1e1a10",
            fg="#95897a",
            font=("Segoe UI", 8),
            anchor="w",
        ).pack(fill="x", padx=8, pady=(4, 8))

        self.checklist_frame.pack(
            side="bottom", fill="x", padx=24, pady=(0, 10), before=self.log_view
        )


def main():
    if not is_admin() and "--no-elevate" not in sys.argv:
        # Re-launch with the UAC prompt so the firewall rule can be added.
        if relaunch_elevated() > 32:
            return
        # The user declined the prompt: carry on unsigned rather than refuse.
    if not os.path.isfile(payload(BRIDGE_EXE)):
        messagebox.showerror(APP_NAME, "The installer is missing its bridge payload.")
        return
    Setup().mainloop()


if __name__ == "__main__":
    main()
