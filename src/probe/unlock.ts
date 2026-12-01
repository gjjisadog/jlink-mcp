import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { packageRoot } from "../utils/version";
import type { JLinkConfig } from "./jlink";

type Method = { tool: "Commander" | "DevPro" | "native"; family: string };

export function unlockMethod(device: string): Method | undefined {
  const name = device.toUpperCase();
  const commander: [RegExp, string][] = [
    [/^LM3S[0-9]/, "LM3Sxxx"], [/^EFM32G[0-9]/, "EFM32Gxxx"],
    [/^LPC5460[0-9]/, "LPC5460x"],
    [/^M(?:K(?:L|V|W|E|M)?[0-9]|KE[AZ][0-9])/, "Kinetis"],
  ];
  for (const [pattern, family] of commander) {
    if (pattern.test(name)) return { tool: "Commander", family };
  }
  const stm = name.match(/^STM32(C0|F[0-4]|G4|L[0145]|WB(?=[135])|WL(?=[5E][45]))[A-Z0-9]/);
  let family = stm?.[1];
  if (/^STM32F7[2345]/.test(name)) family = "F72_F73_F74_F75";
  if (/^STM32F7[67]/.test(name)) family = "F76_F77";
  const g0 = name.match(/^STM32G0[0-9BC]([01])/);
  if (g0) family = "G0x" + g0[1];
  if (/^STM32H7(?:43|53|50)/.test(name)) family = "H743_53_50";
  if (/^STM32H7(?:45|47|55|57)/.test(name)) family = "H745_47_55_57";
  if (/^STM32H7[AB]3/.test(name)) family = "H7A3_B3";
  if (family) return { tool: "DevPro", family: "STM32" + family };

  // U5's DevPro operation needs lifecycle-specific inputs. Use the DLL's
  // ordinary device-specific offer for recoverable, password-free targets.
  if (/^STM32U5/.test(name)) return { tool: "native", family: "STM32U5" };
  if (/^GD32F(?:[123][0-9]{2}|403)/.test(name)) return { tool: "native", family: "GD32" };
  if (/^AT32F(?:403A|407)/.test(name)) return { tool: "native", family: "AT32" };
  if (/^NRF52840(?:_XXAA)?$/.test(name)) return { tool: "native", family: "nRF52840" };
  return undefined;
}

export const permanentProtection = /permanently readprotected|protection set to level high|mass erase is disabled|chip erase is locked|unlock via debug port is disabled/i;
export const detectedProtection = /(?:^|\n)\s*(?:J-Link(?: log:|>)\s*)?(?:Secured (?:AT32 |GD32 |ST |STM32 )?device detected|Device is readprotected \(RDP level 1\)|Active read and\/or write protected(?: and\/or secure)? STM32 device detected|(?:The MDM-AP status register|CTRL-AP|AHB-AP CSW register) indicates that the device is secured)\./i;

const run = promisify(execFile);
const runOptions = { timeout: 120000, killSignal: "SIGKILL" as const, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };

// A separate process scopes the SEGGER dialog callback to one probe connection.
export async function nativeAccess(config: JLinkConfig, serial: string, allow: boolean, flashBase: number): Promise<"accessible" | "locked" | "unlocked" | "unreachable"> {
  const root = packageRoot();
  if (!root) throw new Error("Cannot locate the packaged J-Link unlock helper.");
  const helper = path.join(root, "scripts", "jlink-native-unlock.py");
  const interpreter = process.platform === "win32" ? "python" : "python3";
  const args = ["-I", helper, config.installDir, config.device, config.interface, String(config.speed), serial, allow ? "recover" : "check", String(flashBase)];
  let stdout: string;
  try {
    ({ stdout } = await run(interpreter, args, runOptions));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Recovery requires Python 3 (${interpreter} on PATH).`);
    throw error;
  }
  const state = stdout.trim().split(/\r?\n/).pop();
  if (state === "accessible" || state === "locked" || state === "unlocked" || state === "unreachable") return state;
  throw new Error("SEGGER did not report the target's access state.");
}

export async function provisionerUnlock(config: JLinkConfig, serial: string, family: string): Promise<void> {
  if (config.interface !== "SWD") throw new Error("SEGGER's STM32 PerformUnlock scripts require SWD.");
  const script = path.join(config.installDir, "Script", `PCode_DevPro_ST_${family}.pex`);
  if (!fs.existsSync(script)) throw new Error(`Missing SEGGER unlock script: ${script}. Check JLINK_INSTALL_DIR.`);
  const exe = path.join(config.installDir, process.platform === "win32" ? "DevPro.exe" : "DevProExe");
  const { stdout, stderr } = await run(exe, ["-USB", serial, "-operation", "PerformUnlock", "-if", "SWD",
    "-speed", String(config.speed), "-ScriptFile", script], runOptions);
  const log = stdout + "\n" + stderr;
  if (/\b(error|failed)\b/i.test(log) || !/option bytes reset successfully/i.test(log)) {
    throw new Error("DevPro did not confirm the option-byte reset. " + log.trim().slice(-1200));
  }
}
