"""Use the installed SEGGER library's connection-time protection dialog once."""
import ctypes as c
from pathlib import Path
import re
import sys


def access(directory, device, interface, speed, serial, mode, flash_base):
    names = {"darwin": ["libjlinkarm.dylib"], "win32": ["JLink_x64.dll", "JLinkARM.dll"]}
    library = next((Path(directory) / n for n in names.get(sys.platform, ["libjlinkarm.so"])
                    if (Path(directory) / n).is_file()), None)
    if library is None:
        raise ValueError("SEGGER library missing. Set JLINK_INSTALL_DIR to the matching J-Link installation.")
    dll = c.CDLL(str(library.resolve()))
    callback = c.CFUNCTYPE(c.c_int, c.c_char_p, c.c_char_p, c.c_uint32)
    offered = False
    accepted = False
    declined = False
    permanent = False
    detected = False
    last_error = ""

    log_callback = c.CFUNCTYPE(None, c.c_char_p)

    @log_callback
    def log(line):
        nonlocal permanent, detected, last_error
        msg = (line or b"").decode(errors="replace").strip()
        if re.search(r"permanently readprotected|protection set to level high|"
                     r"protection is set (?:but|and) mass erase is disabled|chip erase is locked", msg, re.I):
            permanent = True
        if re.search(r"\bsecured (?:AT32 |GD32 |ST |STM32 )?device detected\.|"
                     r"device is readprotected \(RDP level 1\)|"
                     r"(?:CTRL-AP|MDM-AP status register|AHB-AP CSW register) indicates that the device is secured", msg, re.I):
            detected = True
        if "error" in msg.lower() or "failed" in msg.lower():
            last_error = msg

    @callback
    def on_protection(title, message, flags):
        nonlocal offered, accepted, declined
        # SEGGER passes the title and description of the proposed operation.
        # Accept only a documented erasing recovery, once, for this invocation.
        text = b" ".join((title or b"", message or b"")).lower()
        erases = re.search(rb"mass.?eras|eras(?:e|ing) (?:the |all |entire |internal |user |flash|device)", text)
        if not erases or permanent or b"permanently locked" in text or b"password" in text:
            declined = True
            return 2  # JLINK_DLG_BUTTON_NO
        offered = True
        if mode == "recover" and not accepted:
            accepted = True
            return 1  # JLINK_DLG_BUTTON_YES
        return 2

    dll.JLINKARM_OpenEx.restype = c.c_char_p
    dll.JLINKARM_OpenEx.argtypes = [log_callback, log_callback]
    dll.JLINKARM_GetSN.restype = c.c_uint32
    dll.JLINKARM_ReadMem.argtypes = [c.c_uint32, c.c_uint32, c.c_void_p]
    dll.JLINK_SetHookUnsecureDialog.argtypes = [callback]
    if dll.JLINKARM_EMU_SelectByUSBSN(c.c_uint32(int(serial))) < 0:
        raise ValueError("Cannot select the requested USB probe.")
    try:
        error = dll.JLINKARM_OpenEx(log, log)
        if error is not None:
            raise ValueError(error.decode(errors="replace"))
        if dll.JLINKARM_GetSN() != int(serial):
            raise ValueError("Connected probe serial does not match the selection.")
        dll.JLINK_SetHookUnsecureDialog(on_protection)
        if dll.JLINKARM_TIF_Select({"JTAG": 0, "SWD": 1}[interface]) < 0:
            raise ValueError("Selected debug interface is unavailable.")
        dll.JLINKARM_SetSpeed(int(speed))
        error_buf = c.create_string_buffer(256)
        code = dll.JLINKARM_ExecCommand(("Device = " + device).encode(), error_buf, len(error_buf))
        if code >= 0 and (not offered or accepted) and not declined and not permanent and not dll.JLINKARM_IsConnected():
            code = dll.JLINKARM_Connect()
        if permanent:
            raise ValueError("SEGGER reports permanent protection or disabled mass erase.")
        if declined:
            raise ValueError("SEGGER requested an unrecognized protection operation.")
        if (offered or detected) and not accepted:
            return "locked"
        if code < 0 or not dll.JLINKARM_IsConnected():
            print(error_buf.value.decode(errors="replace") or last_error or "Cannot attach to target.", file=sys.stderr)
            return "unreachable"
        # An actual Cortex-M CPUID read establishes debug access even for a blank chip.
        cpuid = c.c_uint32()
        if dll.JLINKARM_ReadMem(0xE000ED00, 4, c.byref(cpuid)) != 4 or cpuid.value >> 24 != 0x41:
            raise ValueError("Could not verify Cortex-M debug access by reading CPUID.")
        if dll.JLINKARM_ReadMem(c.c_uint32(int(flash_base)), 4, c.byref(c.c_uint32())) != 4:
            raise ValueError("Cannot verify access to the first flash bank.")
        return "unlocked" if accepted else "accessible"
    finally:
        dll.JLINKARM_Close()


if __name__ == "__main__":
    try:
        print(access(*sys.argv[1:]))
    except (OSError, AttributeError, ValueError, KeyError) as exc:
        sys.exit(str(exc))
