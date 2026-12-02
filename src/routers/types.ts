// A router Nexus Control controls. Every router type drives the same routing Engine (names, virtuals, buses, locks,
// pending → confirmed tally, divergence); only the device side differs.
import type { EventEmitter } from "node:events";
import type { Engine } from "../engine/engine.js";

export type RouterType = "ultrix" | "videohub" | "atem";
export const ROUTER_TYPES: RouterType[] = ["ultrix", "videohub", "atem"];
export const TYPE_LABEL: Record<RouterType, string> = { ultrix: "Ross Ultrix (SW-P-08)", videohub: "Blackmagic Videohub", atem: "Blackmagic ATEM" };

/** Stored row (table `router`). `config` is type-specific JSON. */
export interface RouterRow { id: number; type: RouterType; name: string; config: any }

export interface RouterRt extends EventEmitter {
  readonly row: RouterRow;
  readonly engine: Engine;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** connection / device status for the UI (shape depends on type) */
  status(): { up: boolean; label: string; detail?: string; [k: string]: unknown };
  /** extra state merged into the router's snapshot */
  extra(): Record<string, unknown>;
  /** apply a config change (connection settings etc.) */
  configure(cfg: any): Promise<void>;
  /** Names from the device for Configuration → Generate (sources incl. virtuals / destinations); null = use 1:1 numbering */
  generate?(kind: "sources" | "dests"): { sources?: { name: string; port: number; levels: number[] }[]; virtuals?: { name: string; levels: Record<number, string> }[]; dests?: { name: string; port: number; levels: number[] }[] } | null;
  resync(): Promise<void>;
}
