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

import { audioMapping, routesToEdits } from "../src/atem/xml.js";
import { constellationXml, fullId } from "./fixtures/atem-mapping.js";

describe("ATEM XML audio mapping (Constellation-shaped, synthetic)", () => {
  const xml = constellationXml();
  it("finds outputs (id + sourceId) and sources (id + name) by attribute shape and splits the ids", () => {
    const m = audioMapping(parseXml(xml))!;
    expect(m.path).toBe("Profile/AudioMapping");
    expect(m.outputs).toHaveLength(32 + 4 * 8);
    const aux3 = m.outputs.find((o) => o.id === fullId(2003, 2))!;
    expect(aux3).toMatchObject({ outputId: 2003, pair: 2, name: "Aux3 5/6", sourceId: 0 });
    expect(m.sources.find((s) => s.sourceId === 1505)).toMatchObject({ pair: 0, name: "MADI 5" });
    expect(m.sources.some((s) => s.name.startsWith("Cam"))).toBe(false); // <Input> in Settings has no sourceId sibling scope
    expect(summarize(xml).mapping!.outputs.length).toBe(64);
    expect(summarize(xml).candidates).toContain("Profile/AudioMapping");
  });
  it("routes MADI and SDI input channel pairs to individual SDI (aux) output pairs, changing only sourceId values", () => {
    const routes = { [fullId(2003, 2)]: fullId(1505, 0), [fullId(2001, 7)]: fullId(6, 3), [fullId(1010, 0)]: fullId(2101, 0) };
    const r = routesToEdits(xml, routes); expect(r.edits).toHaveLength(3); expect(r.unknownOutputs).toEqual([]);
    const { xml: out, changed } = applyEdits(xml, r.edits); expect(changed).toBe(3);
    expect(out).toContain(`<Output id="${fullId(2003, 2)}" sourceId="${fullId(1505, 0)}" name="Aux3 5/6"/>`);
    expect(out).toContain(`<Output id="${fullId(1010, 0)}" sourceId="${fullId(2101, 0)}" name="MADI1 10 1/2"/>`);
    // everything else identical: the diff is exactly the three numbers
    const strip = (s: string) => s.replace(/sourceId="\d+"/g, "");
    expect(strip(out)).toBe(strip(xml)); expect(out.length - xml.length).toBe(String(fullId(1505, 0)).length - 1 + String(fullId(6, 3)).length - 1 + String(fullId(2101, 0)).length - 1);
    const m2 = audioMapping(parseXml(out))!; expect(m2.outputs.find((o) => o.id === fullId(2001, 7))!.sourceId).toBe(fullId(6, 3));
  });
  it("reports outputs / sources that are not in the file instead of inventing them", () => {
    const r = routesToEdits(xml, { [fullId(2024, 0)]: fullId(1, 0), [fullId(2001, 0)]: fullId(1599, 0) });
    expect(r.edits).toHaveLength(0); expect(r.unknownOutputs).toEqual([fullId(2024, 0)]); expect(r.unknownSources).toEqual([fullId(1599, 0)]);
    expect(() => routesToEdits("<a><b x='1'/></a>", {})).toThrow(/no audio mapping/);
  });
  it("extracting the mapping keeps the Profile wrapper and drops the other sections", () => {
    const m = audioMapping(parseXml(xml))!; const part = extractSections(xml, [m.section]);
    expect(part).toContain("<Profile"); expect(part).toContain("<AudioOutputs>"); expect(part).not.toContain("MacroPool"); expect(part).not.toContain("Settings");
    expect(audioMapping(parseXml(part))!.outputs).toHaveLength(64);
  });
});
