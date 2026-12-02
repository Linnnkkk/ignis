import { describe, it, expect } from "vitest";
import { keepDroppedName, blockFileNavigation } from "./file-drop.js";

const png = (name) => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png", lastModified: 7 });

describe("dropped image names", () => {
  it("keeps name and bytes of an image dropped from another app", async () => {
    const out = keepDroppedName(png("截图 一.png"), { type: "drop" });
    expect(out.name).toBe("截图 一.png");
    expect(out.type).toBe("");
    expect(out.lastModified).toBe(7);
    expect([...new Uint8Array(await out.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("leaves pasted images and other types to Obsidian", () => {
    const pasted = png("image.png");
    expect(keepDroppedName(pasted, { type: "paste" })).toBe(pasted);
    expect(keepDroppedName(pasted, undefined)).toBe(pasted);
    const pdf = new File(["x"], "a.pdf", { type: "application/pdf" });
    expect(keepDroppedName(pdf, { type: "drop" })).toBe(pdf);
  });

  it("keeps the Pasted image name when the file has no usable extension", () => {
    for (const name of ["", "photo", ".png"]) {
      const f = png(name);
      expect(keepDroppedName(f, { type: "drop" })).toBe(f);
    }
  });
});

describe("files dropped outside a drop zone", () => {
  const event = (type, types, prevented = false) => ({
    type,
    defaultPrevented: prevented,
    dataTransfer: { types, dropEffect: "copy" },
    preventDefault() { this.defaultPrevented = true; },
  });

  it("never lets the WebView navigate to the dropped file", () => {
    const drop = event("drop", ["Files"]);
    blockFileNavigation(drop);
    expect(drop.defaultPrevented).toBe(true);
    const over = event("dragover", ["Files"]);
    blockFileNavigation(over);
    expect(over.defaultPrevented).toBe(true);
  });

  it("leaves the drop effect to Obsidian's own listeners", () => {
    const over = event("dragover", ["Files"]);
    blockFileNavigation(over);
    expect(over.dataTransfer.dropEffect).toBe("copy");
  });

  it("leaves text and in-app drags alone", () => {
    const text = event("drop", ["text/plain"]);
    blockFileNavigation(text);
    expect(text.defaultPrevented).toBe(false);
  });
});
