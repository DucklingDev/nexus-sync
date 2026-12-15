import { describe, expect, it } from "vitest";
import { buildConflictCopyPath, isMergeableTextPath, threeWayMerge } from "./merge.js";

describe("threeWayMerge", () => {
  it("merges concurrent appends cleanly (ICT note scenario from design doc)", () => {
    const base = "今天学习 ICT。";
    const local = "今天学习 ICT。\n复习 FVG 和订单块。";
    const remote = "今天学习 ICT。\n晚上复盘 NQ。";

    const result = threeWayMerge(base, local, remote);
    expect(result.hasConflict).toBe(false);
    expect(result.merged).toBe("今天学习 ICT。\n复习 FVG 和订单块。\n晚上复盘 NQ。");
  });

  it("merges non-overlapping edits in different sections cleanly", () => {
    const base = "line 1\nline 2\nline 3\nline 4";
    const local = "line 1 edited\nline 2\nline 3\nline 4";
    const remote = "line 1\nline 2\nline 3\nline 4 edited";

    const result = threeWayMerge(base, local, remote);
    expect(result.hasConflict).toBe(false);
    expect(result.merged).toBe("line 1 edited\nline 2\nline 3\nline 4 edited");
  });

  it("detects true conflicting edits on the same line", () => {
    const base = "entry: 21500";
    const local = "entry: 21510";
    const remote = "entry: 21520";

    const result = threeWayMerge(base, local, remote);
    expect(result.hasConflict).toBe(true);
  });

  it("identifies mergeable text extensions and builds conflict copy paths", () => {
    expect(isMergeableTextPath("notes/daily.md")).toBe(true);
    expect(isMergeableTextPath("attachments/photo.png")).toBe(false);

    const conflictPath = buildConflictCopyPath("notes/daily.md", "Mac mini M4", Date.UTC(2026, 11, 16, 1, 20, 0));
    expect(conflictPath).toBe("notes/daily.conflict-Mac-mini-M4-2026-12-16T01-20-00.md");
  });
});
