/**
 * Device and microphone choices made in the waiting room, carried into the live
 * room (FR-INTERVIEW-005/009). They describe this browser session only: they
 * live in `sessionStorage` and are never sent to the server.
 */
export const DEVICE_PREFERENCES_KEY = "aimis:interview-devices";

export interface DevicePreferences {
  micId: string | null;
  speakerId: string | null;
  muted: boolean;
  /**
   * The waiting room's local camera preview choice. It is a preference only:
   * the interview room has no camera control and never records video.
   */
  cameraOn: boolean;
}

export const DEFAULT_DEVICE_PREFERENCES: DevicePreferences = {
  micId: null,
  speakerId: null,
  muted: false,
  cameraOn: false,
};

/** The subset of the Storage API this module needs (injectable in tests). */
export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function deviceId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Parses a stored value defensively: a stale or hand-edited blob is ignored. */
export function parseDevicePreferences(raw: string | null): DevicePreferences {
  if (!raw) return DEFAULT_DEVICE_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_DEVICE_PREFERENCES;
    const record = parsed as Record<string, unknown>;
    return {
      micId: deviceId(record["micId"]),
      speakerId: deviceId(record["speakerId"]),
      muted: record["muted"] === true,
      // A value stored before the camera preference existed has no field, and
      // a hand-edited one may hold anything else: both read as "camera off".
      cameraOn: record["cameraOn"] === true,
    };
  } catch {
    return DEFAULT_DEVICE_PREFERENCES;
  }
}

function browserStorage(): PreferenceStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.sessionStorage;
  } catch {
    // Storage can be blocked (privacy modes); device choices are optional.
    return undefined;
  }
}

export function readDevicePreferences(
  storage: PreferenceStorage | undefined = browserStorage(),
): DevicePreferences {
  if (!storage) return DEFAULT_DEVICE_PREFERENCES;
  try {
    return parseDevicePreferences(storage.getItem(DEVICE_PREFERENCES_KEY));
  } catch {
    return DEFAULT_DEVICE_PREFERENCES;
  }
}

/**
 * The choice the candidate actually made, or null when this session has none.
 *
 * A room must not treat "no stored choice" as consent to start the microphone:
 * a direct room link, a cleared session or a blob without a boolean `muted`
 * flag all mean "no decision yet". Defaults stay available through
 * `readDevicePreferences` for callers that only need a starting value.
 */
export function readStoredDevicePreferences(
  storage: PreferenceStorage | undefined = browserStorage(),
): DevicePreferences | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(DEVICE_PREFERENCES_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof (parsed as Record<string, unknown>)["muted"] !== "boolean") return null;
    return parseDevicePreferences(raw);
  } catch {
    return null;
  }
}

/**
 * The realtime interview joins with an explicit stored choice, or with the
 * microphone OFF. `readDevicePreferences`' `muted: false` default must never
 * be used as consent: a direct room link has no stored decision.
 */
export function realtimeInterviewPreferences(
  stored: DevicePreferences | null,
): DevicePreferences {
  return stored ?? { micId: null, speakerId: null, muted: true, cameraOn: false };
}

export function saveDevicePreferences(
  preferences: DevicePreferences,
  storage: PreferenceStorage | undefined = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(DEVICE_PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    // Quota/private mode: the room still works with the browser defaults.
  }
}
