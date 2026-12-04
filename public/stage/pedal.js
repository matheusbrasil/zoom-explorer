// Stage <-> MS-60B+ connection. Reuses Zoom Explorer's own pedal code (built to the site root),
// so Stage does not re-implement the protocol. Read-only for now: it reads the current patch,
// the patch list and the tempo, and can select a patch (a program change; nothing is stored).
import { MIDIProxyForWebMIDIAPI } from "../MIDIProxyForWebMIDIAPI.js";
import { MIDIDeviceManager } from "../MIDIDeviceManager.js";
import { ZoomDevice } from "../ZoomDevice.js";
import { addThruEffectToMap, extendMapWithMaxNumericalValueIndex } from "../ZoomEffectMaps.js";
import { setLogLevel, LogLevel } from "../Logger.js";

setLogLevel(LogLevel.Warning);

const KEY = "zoom";
const listeners = new Set();
export const pedal = {
  state: "idle",        // idle | nomidi | searching | connecting | connected | error
  message: "",
  device: undefined,
  numPatches: 0,
  loaded: 0,            // patches read so far
  on(fn) { listeners.add(fn); },
};
const emit = (what) => listeners.forEach(fn => fn(what, pedal));
const setState = (state, message = "") => { pedal.state = state; pedal.message = message; emit("state"); };

// CUSTOMIR (public, github.com/matheusbrasil/customir): not in Zoom's own effect list, so describe it here.
const vol = v => ((v <= 150 ? 0.2 * v - 60 : 0.1 * v - 45).toFixed(1));
const cirParams = () => [
  { name: "LO", values: Array.from({ length: 101 }, (_, i) => String(i)), max: 100, default: 50 },
  { name: "HI", values: Array.from({ length: 101 }, (_, i) => String(i)), max: 100, default: 50 },
  { name: "BAL", values: Array.from({ length: 201 }, (_, i) => String(i - 100)), max: 200, default: 200 },
  { name: "VOL", values: Array.from({ length: 511 }, (_, i) => vol(i)), max: 510, default: 270 },
];
const CUSTOM = [[0x0900a002, "CUSTOMIR1"], [0x0900a003, "CUSTOMIR2"], [0x0900a004, "CUSTOMIR3"]];
// parameters whose display is centred (arc grows from the middle)
const CENTRE = { "CUSTOMIR1": { LO: 50, HI: 50, BAL: 100 }, "CUSTOMIR2": { LO: 50, HI: 50, BAL: 100 }, "CUSTOMIR3": { LO: 50, HI: 50, BAL: 100 } };

let mapLoaded = false;
async function loadEffectMap() {
  if (mapLoaded) return;
  const obj = await (await fetch("../zoom-effect-mappings-ms60bp.json")).json();
  const map = new Map(Object.entries(obj).map(([k, v]) => [parseInt(k, 16), v]));
  for (const [id, name] of CUSTOM) if (!map.has(id)) map.set(id, { name, screenName: name, parameters: cirParams() });
  addThruEffectToMap(map);
  extendMapWithMaxNumericalValueIndex(map);
  ZoomDevice.setEffectIDMap(["MS-60B+"], map);
  mapLoaded = true;
}

const CAT = { 0x01: "DYN", 0x02: "FILTER", 0x03: "DRIVE", 0x04: "PREAMP", 0x05: "AMP", 0x06: "MOD", 0x07: "PITCH",
  0x08: "SYNTH", 0x09: "SFX", 0x0A: "DELAY", 0x0B: "REVERB" };

// One effect slot -> what the Stage UI shows
function toFx(es, map) {
  const m = map?.get(es.id);
  const name = m?.name ?? `Unknown ${es.id.toString(16).padStart(8, "0")}`;
  const ctr = CENTRE[name] ?? {};
  // es.parameters[i] is the raw value of map parameter i (Zoom Explorer's "parameter number" is i + 2)
  const params = (m?.parameters ?? []).map((p, i) =>
    [p.name.toUpperCase(), es.parameters[i] ?? 0, p.max, v => String(p.values?.[v] ?? v).trim(), ctr[p.name.toUpperCase()]])
    .filter(p => !p[0].startsWith("HIDDEN"));
  return { id: es.id, name, cat: CAT[(es.id >>> 24) & 0xff] ?? "SFX", on: !!es.enabled, params, known: !!m };
}

// Patch -> chain as shown left to right on the pedal's screen
export function chainOf(patch) {
  const map = pedal.device?.effectIDMap;
  const list = patch?.effectSettings ?? [];
  return list.map(es => toFx(es, map)).filter(f => f.id !== 0).reverse();
}

let manager;
export async function connect() {
  if (pedal.state === "connecting" || pedal.state === "connected") return;
  if (!navigator.requestMIDIAccess) return setState("nomidi", isSecureContext ? "This browser has no Web MIDI" : "Needs HTTPS");
  try {
    setState("connecting", "Asking for MIDI access");
    const midi = new MIDIProxyForWebMIDIAPI();
    if (!(await midi.enable())) return setState("nomidi", "MIDI access was refused");
    await loadEffectMap();
    if (!manager) {
      manager = new MIDIDeviceManager(midi);
      manager.addFactoryFunction(KEY, d => ZoomDevice.isDeviceType(d), (m, d) => new ZoomDevice(m, d));
      manager.addConnectListener((_, dev, key) => { if (key === KEY && pedal.state !== "connected") attach(dev); });
      manager.addDisconnectListener((_, dev, key) => {
        if (key === KEY && dev === pedal.device) { pedal.device = undefined; setState("searching", "Pedal unplugged"); }
      });
    }
    setState("searching", "Looking for the MS-60B+");
    await manager.updateMIDIDeviceList();
    const dev = manager.getDevices(KEY).find(d => d.deviceName.includes("MS-60B+")) ?? manager.getDevices(KEY)[0];
    if (dev) await attach(dev);
    else setState("searching", "Plug in the MS-60B+ over USB");
  } catch (e) {
    setState("error", e?.message ?? String(e));
  }
}

async function attach(dev) {
  try {
    setState("connecting", `Connecting to ${dev.deviceName}`);
    if (!dev.isOpen) await dev.open();
    pedal.device = dev;
    dev.parameterEditEnable();             // the pedal reports knob turns and slot changes
    dev.autoRequestCurrentPatch = true;
    dev.autoRequestProgramChange = true;
    dev.addMemorySlotChangedListener(() => emit("slot"));
    dev.addCurrentPatchChangedListener(() => emit("patch"));
    dev.addEffectParameterChangedListener(() => emit("patch"));
    dev.addEffectSlotChangedListener(() => emit("patch"));
    dev.addTempoChangedListener(() => emit("tempo"));
    await dev.downloadCurrentPatch();
    setState("connected", dev.deviceName);
    emit("patch");
    // read all patch names in the background; the screen fills in as they arrive
    const timer = setInterval(() => { pedal.loaded = dev.patchList.filter(Boolean).length; pedal.numPatches = dev.patchList.length; emit("list"); }, 400);
    try { await dev.updatePatchListFromPedal(); }
    finally { clearInterval(timer); pedal.loaded = dev.patchList.filter(Boolean).length; pedal.numPatches = dev.patchList.length; emit("list"); }
  } catch (e) {
    setState("error", e?.message ?? String(e));
  }
}

export function selectPatch(slot) {
  pedal.device?.setCurrentMemorySlot(slot);
}
