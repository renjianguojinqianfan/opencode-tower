import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { kimiDirectoryEvidence, looksLikeKimiTowerState } from "./foreign-state";

export type RosterEntry = {
  role?: string;
  mission?: string;
  status?: string;
};

export type ModeState = {
  mode?: "on" | "off";
  base?: string | null;
  ownerSessionID?: string | null;
  missions?: string[];
  roster?: Record<string, RosterEntry>;
  reviews?: Record<string, unknown>;
};

export type Mission = {
  id: string;
  ticketID?: string;
  title?: string;
  status: string;
  deps?: string[];
  scope?: string[];
  reviewRound?: number;
  blockers?: string[];
};

export type Review = {
  missionID?: string;
  status: string;
};

export type Snapshot = {
  directory: string;
  state: ModeState;
  missions: Mission[];
  reviews: Review[];
  recovered?: "missing" | "corrupt" | "foreign";
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isModeState(value: unknown): value is ModeState {
  if (!isPlainObject(value)) return false;
  if (value.mode !== "on" && value.mode !== "off") return false;
  if (value.missions !== undefined && !isStringArray(value.missions)) return false;
  if (value.reviews !== undefined && !isPlainObject(value.reviews)) return false;
  if (value.roster !== undefined) {
    if (!isPlainObject(value.roster)) return false;
    if (!Object.values(value.roster).every(isPlainObject)) return false;
  }
  return true;
}

function isMission(value: unknown): value is Mission {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || typeof value.status !== "string") return false;
  if (value.deps !== undefined && !isStringArray(value.deps)) return false;
  if (value.scope !== undefined && !isStringArray(value.scope)) return false;
  if (value.blockers !== undefined && !isStringArray(value.blockers)) return false;
  return true;
}

function isReview(value: unknown): value is Review {
  if (!isPlainObject(value)) return false;
  if (typeof value.status !== "string") return false;
  if (value.missionID !== undefined && typeof value.missionID !== "string") return false;
  return true;
}

type JsonRead<T> =
  | { status: "ok"; value: T }
  | { status: "missing" }
  | { status: "corrupt"; value?: unknown };

async function readJSON<T>(path: string, validate: (value: unknown) => value is T): Promise<JsonRead<T>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt" };
  }
  try {
    const value = JSON.parse(text) as unknown;
    return validate(value) ? { status: "ok", value } : { status: "corrupt", value };
  } catch {
    return { status: "corrupt" };
  }
}

async function readJSONDirectory<T>(directory: string, validate: (value: unknown) => value is T): Promise<T[]> {
  const files = await readdir(directory).catch(() => [] as string[]);
  const values = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map((file) => readJSON<T>(join(directory, file), validate)),
  );
  return values.flatMap((value) => (value.status === "ok" ? [value.value] : []));
}

function sortSnapshotData(missions: Mission[], reviews: Review[]): void {
  missions.sort((a, b) => a.id.localeCompare(b.id));
  reviews.sort((a, b) => (a.missionID ?? "").localeCompare(b.missionID ?? ""));
}

export async function readTuiSnapshot(directory: string): Promise<Snapshot | null> {
  const comms = join(directory, ".tower", "comms");
  const stateResult = await readJSON<ModeState>(join(comms, "state.json"), isModeState);
  if ((await kimiDirectoryEvidence(directory)).length > 0 || (stateResult.status !== "missing" && looksLikeKimiTowerState(stateResult.value))) {
    return {
      directory,
      state: { mode: "off", base: null, ownerSessionID: null, roster: {} },
      missions: [],
      reviews: [],
      recovered: "foreign",
    };
  }
  const [missions, reviews] = await Promise.all([
    readJSONDirectory<Mission>(join(comms, "missions"), isMission),
    readJSONDirectory<Review>(join(comms, "reviews"), isReview),
  ]);
  sortSnapshotData(missions, reviews);

  if (stateResult.status === "ok") {
    return { directory, state: stateResult.value, missions, reviews };
  }
  if (missions.length === 0) return null;

  return {
    directory,
    state: { mode: "off", base: null, ownerSessionID: null, roster: {} },
    missions,
    reviews,
    recovered: stateResult.status,
  };
}
