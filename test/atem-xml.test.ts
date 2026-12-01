// The XML below is SYNTHETIC test input with made-up element names. It is not the ATEM schema; the editor deliberately
// does not depend on specific element names (see src/atem/xml.ts).
import { describe, it, expect } from "vitest";
import { parseXml, summarize, applyEdits, extractSections, findAudioRouting } from "../src/atem/xml.js";

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<!-- synthetic -->
<Show product="Test Switcher" majorVersion="1">
    <Inputs>
        <Input id="1" name="Cam &amp; 1"/>
    </Inputs>
    <Mixer>
        <AudioThing>
            <XRouting>
                <Src id="65536" label="In 1"/>
                <Dst id="131137536" source='0' label="Aux 1"/>
                <Dst id="131137537" source="0" label="Aux 1 b"></Dst>
            </XRouting>
        </AudioThing>
        <VideoRouting><Out id="1" source="2"/></VideoRouting>
    </Mixer>
    <Macros><![CDATA[ <Fake attr="x"/> ]]></Macros>
</Show>
`;

describe("ATEM XML editor (offset-preserving)", () => {
  it("parses elements, attributes, entities; skips comments / CDATA", () => {
    const d = parseXml(SAMPLE);
    expect(d.els[d.root].name).toBe("Show");
    expect(d.els.find((e) => e.name === "Input")!.attrs[1].value).toBe("Cam & 1");
    expect(d.els.some((e) => e.name === "Fake")).toBe(false);
  });
  it("finds the audio routing section by structure (Routing inside audio), not a fixed element name", () => {
    const d = parseXml(SAMPLE);
    expect(findAudioRouting(d).map((i) => d.els[i].name)).toEqual(["XRouting"]); // VideoRouting is not audio
    const s = summarize(SAMPLE);
    expect(s.product).toBe("Test Switcher");
    expect(s.sections).toHaveLength(1);
    expect(s.sections[0].rows.map((r) => r.tag)).toEqual(["Src", "Dst", "Dst"]);
    expect(s.sections[0].columns).toEqual(["id", "label", "source"]);
    expect(s.paths.find((p) => p.path === "Show/Mixer/AudioThing/XRouting/Dst")!.count).toBe(2);
  });
  it("a section can be picked by path when auto-detection does not match the real file", () => {
    const s = summarize(SAMPLE, "Show/Mixer/VideoRouting");
    expect(s.sections[0].rows[0].attrs).toEqual({ id: "1", source: "2" });
    expect(() => summarize(SAMPLE, "Show/Nope")).toThrow(/no element/);
  });
  it("edits change only the attribute values; every other byte is unchanged", () => {
    const s = summarize(SAMPLE); const [a, b] = s.sections[0].rows.filter((r) => r.tag === "Dst");
    const r = applyEdits(SAMPLE, [{ el: a.el, attr: "source", value: "65536", tag: "Dst" }, { el: b.el, attr: "label", value: `A&B "x"`, tag: "Dst" }]);
    expect(r.changed).toBe(2);
    expect(r.xml).toBe(SAMPLE.replace(`source='0'`, `source='65536'`).replace(`label="Aux 1 b"`, `label="A&amp;B &quot;x&quot;"`));
    expect(summarize(r.xml).sections[0].rows[2].attrs.label).toBe(`A&B "x"`);
    expect(applyEdits(SAMPLE, [{ el: a.el, attr: "source", value: "0" }]).changed).toBe(0);
  });
  it("refuses edits that do not match the file", () => {
    const s = summarize(SAMPLE); const dst = s.sections[0].rows[1];
    expect(() => applyEdits(SAMPLE, [{ el: dst.el, attr: "source", value: "1", tag: "Src" }])).toThrow(/expected <Src>/);
    expect(() => applyEdits(SAMPLE, [{ el: dst.el, attr: "nope", value: "1" }])).toThrow(/no attribute nope/);
    expect(() => applyEdits(SAMPLE, [{ el: 9999, attr: "x", value: "1" }])).toThrow(/not in this file/);
  });
  it("rejects malformed XML", () => {
    expect(() => parseXml("<a><b></a>")).toThrow(/mismatched/);
    expect(() => parseXml("<a>")).toThrow(/unclosed/);
  });
  it("extracts just the routing section inside its ancestors (for macro recording)", () => {
    const s = summarize(SAMPLE); const small = extractSections(SAMPLE, [s.sections[0].el]);
    expect(small.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    const d = summarize(small);
    expect(d.root.attrs.product).toBe("Test Switcher");
    expect(d.sections[0].rows).toHaveLength(3);
    expect(small).not.toContain("Inputs"); expect(small).not.toContain("VideoRouting");
  });
});
