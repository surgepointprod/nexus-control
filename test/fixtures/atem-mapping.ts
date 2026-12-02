// SYNTHETIC ATEM Software Control export shaped like the published Constellation 8K audio-mapping sample
// (tools.byjeppesen.dk/atemaudio): Profile/AudioMapping/AudioOutputs/Output{id,sourceId,name} and
// AudioSources/Source{id,name}, ids = device id × 65536 + channel pair. Generated here; not copied from a real file.
// The other sections (Settings, MacroPool) are filler to prove edits leave the rest of the file byte-identical.
const id = (dev: number, pair: number) => dev * 65536 + pair;
const P = ["1/2", "3/4", "5/6", "7/8", "9/10", "11/12", "13/14", "15/16"];
export function constellationXml(o: { inputs?: number; auxes?: number; madi?: number; product?: string } = {}) {
  const nIn = o.inputs ?? 8, nAux = o.auxes ?? 4, nMadi = o.madi ?? 32;
  const out: string[] = [], src: string[] = [];
  for (let m = 1; m <= nMadi; m++) out.push(`            <Output id="${id(1000 + m, 0)}" sourceId="${m <= nIn ? id(m, 0) : 0}" name="MADI1 ${m} 1/2"/>`);
  for (let a = 1; a <= nAux; a++) for (let p = 0; p < 8; p++) out.push(`            <Output id="${id(2000 + a, p)}" sourceId="${p === 0 ? id(2301, 0) : 0}" name="Aux${a} ${P[p]}"/>`);
  src.push(`            <Source id="0" name="No Audio"/>`);
  for (let i = 1; i <= nIn; i++) for (let p = 0; p < 8; p++) src.push(`            <Source id="${id(i, p)}" name="Input ${i} ${P[p]}"/>`);
  src.push(`            <Source id="${id(1301, 0)}" name="Microphone"/>`);
  for (let m = 1; m <= nMadi; m++) src.push(`            <Source id="${id(1500 + m, 0)}" name="MADI ${m}"/>`);
  src.push(`            <Source id="${id(2101, 0)}" name="Production Talkback"/>`, `            <Source id="${id(2301, 0)}" name="Program 1/2"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Profile majorVersion="2" minorVersion="1" product="${o.product ?? "ATEM Constellation 8K (synthetic)"}">
    <Settings>
        <Input id="1" longName="Cam &amp; 1" shortName='CAM1'/>
    </Settings>
    <AudioMapping>
        <AudioOutputs>
${out.join("\n")}
        </AudioOutputs>
        <AudioSources>
${src.join("\n")}
        </AudioSources>
    </AudioMapping>
    <MacroPool><Macro index="0" name="Open"/></MacroPool>
</Profile>
`;
}
export { id as fullId };
