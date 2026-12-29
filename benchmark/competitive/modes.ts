/**
 * What is compared. Edit the two Skimroom lists here; nothing else needs to change.
 *
 * A strategy name that this checkout does not know is left out of the run and
 * recorded under `missingStrategies`, so an old result cannot pass for a new one.
 */
import { TOOL_RESULT_STRATEGY_NAMES } from "../../src/proxy/transformation-types.js";

export interface SkimroomMode {
  readonly kind: "skimroom";
  readonly strategies: readonly string[];
  /** Further `toolResults` options, for features that are not a strategy name. */
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface HeadroomProxyMode {
  readonly kind: "headroom-proxy";
  readonly flags: readonly string[];
  readonly defines: string;
}

export interface HeadroomLibraryMode {
  readonly kind: "headroom-library";
  /** Keyword arguments for the public `CompressConfig`. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly defines: string;
}

export type Mode =
  { readonly kind: "none" } | SkimroomMode | HeadroomProxyMode | HeadroomLibraryMode;

/**
 * Strategies whose output is a lossy selection, reported apart from the rest. None
 * exists today, so there is no aggressive Skimroom mode either.
 */
export const AGGRESSIVE_STRATEGIES: readonly string[] = [];

export const MODES: Readonly<Record<string, Mode>> = {
  none: { kind: "none" },
  /** The released defaults. The committed result was measured with the released code. */
  "skimroom-alpha2": {
    kind: "skimroom",
    strategies: ["json-compaction", "log-compaction"],
  },
  "skimroom-lossless": {
    kind: "skimroom",
    strategies: ["json-compaction", "search-grouping", "line-numbers"],
  },
  "skimroom-reversible": {
    kind: "skimroom",
    strategies: [
      "json-compaction",
      "log-compaction",
      "search-grouping",
      "line-numbers",
      "terminal-output",
      "json-table",
      "repeat-reference",
    ],
  },
  "headroom-default": {
    kind: "headroom-proxy",
    flags: [],
    defines:
      "`headroom proxy` without compression flags: cache mode, retrieval markers on, and the Kompress ML model on whenever its runtime is installed.",
  },
  "headroom-no-ml": {
    kind: "headroom-proxy",
    flags: ["--disable-kompress"],
    defines: "The default with `--disable-kompress`: structural compressors only.",
  },
  "headroom-lossless": {
    kind: "headroom-proxy",
    flags: ["--lossless"],
    defines: "`--lossless`: documented as compaction without any retrieval marker.",
  },
  "headroom-ml": {
    kind: "headroom-proxy",
    flags: ["--mode", "token"],
    defines:
      "`--mode token` with the ML model on: earlier turns may be rewritten, documented as the setting for the largest compression.",
  },
  "headroom-library": {
    kind: "headroom-library",
    config: {},
    defines:
      "`headroom.compress()` with its default CompressConfig (protects the last 4 messages).",
  },
  "headroom-library-unprotected": {
    kind: "headroom-library",
    config: { protect_recent: 0 },
    defines: "`headroom.compress()` with `protect_recent=0`.",
  },
};

export function resolveStrategies(mode: SkimroomMode): {
  used: string[];
  missing: string[];
} {
  const known: readonly string[] = TOOL_RESULT_STRATEGY_NAMES;
  return {
    used: mode.strategies.filter((name) => known.includes(name)),
    missing: mode.strategies.filter((name) => !known.includes(name)),
  };
}
