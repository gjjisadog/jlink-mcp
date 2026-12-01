"""Exercise the ctypes dialog against a fake SEGGER library, without a probe."""
import ctypes
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock, patch

access = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/jlink-native-unlock.py"))["access"]


class NativeUnlockTest(unittest.TestCase):
    def run_access(self, mode="check", *, prompt=b"Unsecuring will erase the entire device.",
                   diagnostic=None, flash_read=4, serial=123, repeat=False):
        dll = Mock()
        dll.JLINKARM_EMU_SelectByUSBSN.return_value = 0
        dll.JLINKARM_GetSN.return_value = serial
        dll.JLINKARM_TIF_Select.return_value = 0
        dll.JLINKARM_IsConnected.return_value = 1
        self.answers = []

        def select_device(*_args):
            if diagnostic:
                dll.JLINKARM_OpenEx.call_args.args[0](diagnostic)
            if prompt:
                dialog = dll.JLINK_SetHookUnsecureDialog.call_args.args[0]
                self.answers.append(dialog(b"Secured device detected.", prompt, 0x10000000))
                if repeat:
                    self.answers.append(dialog(b"Secured device detected.", prompt, 0x10000000))
            return 0

        def read_memory(address, count, result):
            if address == 0xE000ED00:
                ctypes.cast(result, ctypes.POINTER(ctypes.c_uint32))[0] = 0x410FC241
                return count
            self.assertEqual(address.value, 0x08000000)
            return flash_read

        dll.JLINKARM_OpenEx.return_value = None
        dll.JLINKARM_ExecCommand.side_effect = select_device
        dll.JLINKARM_ReadMem.side_effect = read_memory
        with patch.object(Path, "is_file", return_value=True), patch.object(ctypes, "CDLL", return_value=dll):
            try:
                return access("/mock", "STM32F407VG", "SWD", "4000", "123", mode, "134217728")
            finally:
                dll.JLINKARM_Close.assert_called_once()

    def test_probe_only_declines_and_recovery_authorizes_one_erase(self):
        self.assertEqual(self.run_access(), "locked")
        self.assertEqual(self.answers, [2])
        self.assertEqual(self.run_access("recover", repeat=True), "unlocked")
        self.assertEqual(self.answers, [1, 2])

    def test_requires_matching_serial_and_readable_flash(self):
        with self.assertRaisesRegex(ValueError, "serial"):
            self.run_access(serial=124)
        self.assertEqual(self.answers, [])
        with self.assertRaisesRegex(ValueError, "flash bank"):
            self.run_access(prompt=None, flash_read=0)
        self.assertEqual(self.run_access(prompt=None), "accessible")

    def test_declines_permanent_and_unknown_dialogs(self):
        with self.assertRaisesRegex(ValueError, "permanent"):
            self.run_access("recover", diagnostic=b"ERROR: Device is permanently readprotected (RDP level 2).")
        self.assertEqual(self.answers, [2])
        with self.assertRaisesRegex(ValueError, "unrecognized"):
            self.run_access("recover", prompt=b"Enter credential?")
        self.assertEqual(self.answers, [2])


if __name__ == "__main__":
    unittest.main()
