import { describe, expect, it } from "vitest";
import { SimpleEventBus } from "./index.js";

describe("@nexus/sdk SimpleEventBus", () => {
  it("delivers events to subscribers and supports unsubscribe & once", () => {
    const bus = new SimpleEventBus();
    const received: string[] = [];

    const off = bus.on<{ word: string }>("english:word-added", (p) => {
      received.push(p.word);
    });
    bus.once<{ word: string }>("english:word-added", (p) => {
      received.push(`once:${p.word}`);
    });

    bus.emit("english:word-added", { word: "nexus" });
    bus.emit("english:word-added", { word: "sync" });
    off();
    bus.emit("english:word-added", { word: "ignored" });

    expect(received).toEqual(["nexus", "once:nexus", "sync"]);
  });
});
