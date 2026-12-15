import type { DevicePlatform } from "@nexus/protocol";
import { Platform } from "obsidian";

export function detectDevicePlatform(): DevicePlatform {
  if (Platform.isAndroidApp) return "android";
  if (Platform.isIosApp) return "ios";
  if (Platform.isMacOS) return "macos";
  if (Platform.isWin) return "windows";
  return "linux";
}
