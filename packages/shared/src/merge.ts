export interface ThreeWayMergeResult {
  merged: string;
  hasConflict: boolean;
}

/**
 * Line-oriented 3-way merge (base, local, remote).
 * - If only local or only remote changed, picks the changed side cleanly.
 * - If both sides appended or modified non-overlapping regions cleanly, merges both.
 * - If both sides modified the same lines differently, reports hasConflict = true.
 */
export function threeWayMerge(base: string, local: string, remote: string): ThreeWayMergeResult {
  if (local === remote) {
    return { merged: local, hasConflict: false };
  }
  if (local === base) {
    return { merged: remote, hasConflict: false };
  }
  if (remote === base) {
    return { merged: local, hasConflict: false };
  }

  const baseLines = splitLines(base);
  const localLines = splitLines(local);
  const remoteLines = splitLines(remote);

  // Compute common prefix & suffix against base for both local and remote
  const localEdit = computeSingleRegionEdit(baseLines, localLines);
  const remoteEdit = computeSingleRegionEdit(baseLines, remoteLines);

  // Non-overlapping edits on base:
  // Case A: local edit is strictly before remote edit
  if (localEdit.baseEnd <= remoteEdit.baseStart) {
    const mergedLines = [
      ...baseLines.slice(0, localEdit.baseStart),
      ...localEdit.inserted,
      ...baseLines.slice(localEdit.baseEnd, remoteEdit.baseStart),
      ...remoteEdit.inserted,
      ...baseLines.slice(remoteEdit.baseEnd)
    ];
    return { merged: mergedLines.join("\n"), hasConflict: false };
  }

  // Case B: remote edit is strictly before local edit
  if (remoteEdit.baseEnd <= localEdit.baseStart) {
    const mergedLines = [
      ...baseLines.slice(0, remoteEdit.baseStart),
      ...remoteEdit.inserted,
      ...baseLines.slice(remoteEdit.baseEnd, localEdit.baseStart),
      ...localEdit.inserted,
      ...baseLines.slice(localEdit.baseEnd)
    ];
    return { merged: mergedLines.join("\n"), hasConflict: false };
  }

  // Special case: both sides purely appended to the exact same insertion point (e.g. end of note)
  if (
    localEdit.baseStart === localEdit.baseEnd &&
    remoteEdit.baseStart === remoteEdit.baseEnd &&
    localEdit.baseStart === remoteEdit.baseStart
  ) {
    const mergedLines = [
      ...baseLines.slice(0, localEdit.baseStart),
      ...localEdit.inserted,
      ...remoteEdit.inserted,
      ...baseLines.slice(localEdit.baseStart)
    ];
    return { merged: mergedLines.join("\n"), hasConflict: false };
  }

  return { merged: remote, hasConflict: true };
}

interface RegionEdit {
  baseStart: number;
  baseEnd: number;
  inserted: string[];
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function computeSingleRegionEdit(base: string[], target: string[]): RegionEdit {
  let prefix = 0;
  const minLen = Math.min(base.length, target.length);
  while (prefix < minLen && base[prefix] === target[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < target.length - prefix &&
    base[base.length - 1 - suffix] === target[target.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    baseStart: prefix,
    baseEnd: base.length - suffix,
    inserted: target.slice(prefix, target.length - suffix)
  };
}

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".canvas",
  ".base",
  ".json",
  ".css",
  ".yml",
  ".yaml",
  ".csv"
]);

export function isMergeableTextPath(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return TEXT_EXTENSIONS.has(lower.slice(dot));
}

export function buildConflictCopyPath(originalPath: string, deviceName: string, ts = Date.now()): string {
  const safeDevice = deviceName.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "device";
  const stamp = new Date(ts).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const slash = originalPath.lastIndexOf("/");
  const dir = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
  const file = slash >= 0 ? originalPath.slice(slash + 1) : originalPath;
  const dot = file.lastIndexOf(".");
  if (dot > 0) {
    return `${dir}${file.slice(0, dot)}.conflict-${safeDevice}-${stamp}${file.slice(dot)}`;
  }
  return `${dir}${file}.conflict-${safeDevice}-${stamp}`;
}
