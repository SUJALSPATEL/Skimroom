import { isDiagnostic } from "./diagnostics.js";
import { textAt, type Claim, type Line, type OmittedGroup } from "./document.js";

/**
 * Steps of package managers and builds that only say that something is under way.
 *
 * Each kind needs proof from another line of the same output that the step was
 * completed. Without it, nothing is claimed.
 */

function omit(lines: readonly number[], what: string): OmittedGroup {
  return { lines, marker: `[... ${String(lines.length)} ${what} omitted]` };
}

const CARGO_STEP =
  /^(?: {3}Compiling| {4}Checking| {2}Downloaded) [A-Za-z0-9_-]+ v\d+\.\d+\.\d+\S*(?: \(registry `[^`]+`\))?$/;
const CARGO_END = /^ {4}Finished [`a-z]|^error: could not compile /;

/**
 * Third-party crates. Crates of the workspace are printed with their directory and
 * stay, and so does every message between the steps.
 */
function cargoSteps(lines: readonly Line[]): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  let steps: number[] = [];
  lines.forEach(({ plain }, at) => {
    if (CARGO_STEP.test(plain) && !isDiagnostic(plain)) {
      steps.push(at);
    } else if (CARGO_END.test(plain) && steps.length > 0) {
      groups.push(omit(steps, "steps for third-party crates"));
      steps = [];
    }
  });
  return groups;
}

const DOCKER_LAYER =
  /^([0-9a-f]{12}): (Pulling fs layer|Waiting|Verifying Checksum|Download complete|Pull complete|Already exists)$/;
const DOCKER_END = /^Status: (?:Downloaded newer image|Image is up to date) for \S+$/;

/** `docker pull` without a terminal: every layer has to arrive. */
function dockerPull(lines: readonly Line[]): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  let steps: number[] = [];
  let layers = new Map<string, boolean>();
  lines.forEach(({ plain }, at) => {
    const layer = DOCKER_LAYER.exec(plain);
    if (layer !== null) {
      const [, id = "", state = ""] = layer;
      steps.push(at);
      layers.set(
        id,
        layers.get(id) === true ||
          state === "Pull complete" ||
          state === "Already exists",
      );
    } else if (DOCKER_END.test(plain)) {
      if (steps.length > 0 && [...layers.values()].every(Boolean)) {
        groups.push(
          omit(steps, `progress lines of ${String(layers.size)} complete image layers`),
        );
      }
      steps = [];
      layers = new Map();
    }
  });
  return groups;
}

const BUILDKIT_LAYER =
  /^#(\d+) (?:extracting )?(sha256:[0-9a-f]{64})(?: [\d.]+[kMG]?B \/ [\d.]+[kMG]?B)?(?: [\d.]+s)?( done)?$/;
/** What apt-get prints while it installs packages in such a step. */
const BUILDKIT_APT =
  /^#(\d+) \d+\.\d+ (?:Get:\d+ https?:\/\/\S+ .+ \[[\d.,]+ [kMG]?B\]|Selecting previously unselected package \S+\.|Preparing to unpack \S+ \.\.\.|Unpacking \S+ \(\S+\) \.\.\.)$/;
const BUILDKIT_DONE = /^#(\d+) DONE \d+\.\d+s$/;

/** BuildKit's plain output: downloads and packages of a step that is reported as done. */
function buildkitLayers(lines: readonly Line[]): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  const steps = new Map<string, number[]>();
  lines.forEach(({ plain }, at) => {
    if (!plain.startsWith("#")) {
      return;
    }
    const layer = BUILDKIT_LAYER.exec(plain) ?? BUILDKIT_APT.exec(plain);
    if (layer !== null) {
      if (isDiagnostic(plain)) {
        return;
      }
      const step = layer[1] ?? "";
      const found = steps.get(step) ?? [];
      found.push(at);
      steps.set(step, found);
      return;
    }
    const done = BUILDKIT_DONE.exec(plain)?.[1] ?? "";
    const found = steps.get(done);
    if (found !== undefined) {
      groups.push(omit(found, "download and unpack steps"));
      steps.delete(done);
    }
  });
  return groups;
}

const MAVEN = /^(?:\[INFO\] )?(Downloading|Downloaded) from (\S+: https?:\/\/\S+)(.*)$/;
const MAVEN_SPEED = /^ \([\d.]+ [kMG]?B at [\d.]+ [kMG]?B\/s\)$/;

/** Maven names a file when a download starts and again, with its size, when it ends. */
function mavenDownloads(lines: readonly Line[]): OmittedGroup[] {
  const started = new Map<string, number>();
  let block: number[] = [];
  let files = 0;
  const groups: OmittedGroup[] = [];
  lines.forEach(({ plain }, at) => {
    const match = MAVEN.exec(plain);
    const [, verb = "", source = "", rest = ""] = match ?? [];
    if (match === null || isDiagnostic(plain)) {
      return;
    }
    if (verb === "Downloading" && rest === "" && !started.has(source)) {
      started.set(source, at);
    } else if (verb === "Downloaded" && MAVEN_SPEED.test(rest)) {
      const from = started.get(source);
      if (from !== undefined) {
        block.push(from, at);
        files += 1;
        started.delete(source);
      }
    }
  });
  if (files > 0) {
    block = block.sort((a, b) => a - b);
    const marker = `[... ${String(files)} completed Maven downloads omitted]`;
    groups.push({ lines: block, marker });
  }
  return groups;
}

const NPM_FETCH =
  /^npm http (?:fetch|cache) (?:GET (?:200|304) )?\S+(?: \d+ms)?(?: \(cache [a-z]+\))?$/;
const NPM_END = /^(?:added|removed|changed) \d+ packages?\b|^up to date\b/;

function npmFetches(lines: readonly Line[]): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  let steps: number[] = [];
  lines.forEach(({ plain }, at) => {
    if (NPM_FETCH.test(plain) && !isDiagnostic(plain)) {
      steps.push(at);
    } else if (NPM_END.test(plain) && steps.length > 0) {
      groups.push(omit(steps, "successful npm requests"));
      steps = [];
    }
  });
  return groups;
}

const PIP_COLLECTING =
  /^Collecting ([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(\S*)(?: \(from .+\))?$/;
const PIP_FILE =
  /^ {0,2}(?:Downloading|Using cached) \S+\.(?:whl|tar\.gz|zip)(?:\.metadata)?(?: \([\d.]+ [kMG]?B\))?$/;
const PIP_BAR =
  /^ {5}━+ [\d.]+\/[\d.]+ [kMG]?B(?: [\d.]+ [kMG]?B\/s)?(?: eta [\d:]+)? *$/;
const PIP_INSTALLING = /^Installing collected packages: (.+)$/;
const PIP_END = /^Successfully installed (.+)$/;

const pipName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

/** pip, when every package it collected is in the list of installed ones. */
function pipInstall(lines: readonly Line[]): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  let steps: number[] = [];
  let collected: string[] = [];
  lines.forEach(({ plain }, at) => {
    const package_ = PIP_COLLECTING.exec(plain);
    const installing = PIP_INSTALLING.exec(plain);
    if (package_ !== null) {
      collected.push(pipName(package_[1] ?? ""));
    } else if (installing !== null) {
      collected.push(...(installing[1] ?? "").split(", ").map(pipName));
    }
    // Several bars in a row are one download, which `findProgress` reduces.
    const bar =
      PIP_BAR.test(plain) &&
      !PIP_BAR.test(textAt(lines, at - 1)) &&
      !PIP_BAR.test(textAt(lines, at + 1));
    const step = package_ !== null || installing !== null || bar || PIP_FILE.test(plain);
    if (step && !isDiagnostic(plain)) {
      steps.push(at);
      return;
    }
    const end = PIP_END.exec(plain);
    if (end !== null) {
      const installed = new Set(
        (end[1] ?? "").split(" ").map((item) => pipName(item.replace(/-[^-]+$/, ""))),
      );
      if (collected.length > 0 && collected.every((name) => installed.has(name))) {
        groups.push(omit(steps, "collecting and downloading steps"));
      }
      steps = [];
      collected = [];
    }
  });
  return groups;
}

const PIP_SATISFIED =
  /^Requirement already satisfied: (\S.*?) in (\S.*?)(?: \((from [^()]+)\))?(?: \(([^()\s]+)\))?$/;

/**
 * Joins neighbouring lines that name the same directory; nothing is left out. Lines
 * between them that are omitted anyway do not count.
 */
function pipSatisfied(
  lines: readonly Line[],
  omitted: ReadonlySet<number>,
): OmittedGroup[] {
  const groups: OmittedGroup[] = [];
  let directory = "";
  let found: number[] = [];
  let packages: string[] = [];
  const flush = (): void => {
    if (found.length > 1) {
      groups.push({
        lines: found,
        marker: `Requirement already satisfied in ${directory}: ${packages.join("; ")}`,
      });
    }
    found = [];
    packages = [];
  };
  for (let at = 0; at <= lines.length; at += 1) {
    if (omitted.has(at)) {
      continue;
    }
    const text = textAt(lines, at);
    const match = text.startsWith("Requirement already")
      ? PIP_SATISFIED.exec(text)
      : null;
    const [, name = "", where = "", from, version] = match ?? [];
    if (match === null || where !== directory || isDiagnostic(text)) {
      flush();
    }
    if (match !== null && !isDiagnostic(text)) {
      directory = where;
      found.push(at);
      const source = from === undefined ? "" : ` ${from}`;
      packages.push(`${name}${source}${version === undefined ? "" : ` (${version})`}`);
    }
  }
  return groups;
}

export function findBuildSteps(lines: readonly Line[]): Claim[] {
  const installed = pipInstall(lines);
  const omitted = new Set(installed.flatMap((group) => group.lines));
  const found: Readonly<Record<string, OmittedGroup[]>> = {
    cargo: cargoSteps(lines),
    "docker-pull": dockerPull(lines),
    buildkit: buildkitLayers(lines),
    maven: mavenDownloads(lines),
    npm: npmFetches(lines),
    pip: [...installed, ...pipSatisfied(lines, omitted)],
  };
  return Object.entries(found)
    .filter(([, groups]) => groups.length > 0)
    .map(([format, groups]) => ({ format, groups }));
}
