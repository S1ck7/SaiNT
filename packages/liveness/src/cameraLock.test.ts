import { describe, expect, it } from "vitest";
import { LOCK_MAX_LUMA_DROP, resetCameraControls, settleAndLockCamera, stopCameraTracks, tryLockCameraControls } from "./cheekTracker";

/** Fake camera track: records every applyConstraints call. */
function track(caps: Record<string, unknown>, settings: Record<string, unknown>) {
  const applied: Record<string, unknown>[] = [];
  const t = {
    getCapabilities: () => caps,
    getSettings: () => settings,
    applyConstraints: async (c: MediaTrackConstraints) => {
      applied.push(c.advanced![0] as Record<string, unknown>);
    },
  } as unknown as MediaStreamTrack;
  return { t, applied };
}

const ANDROID_CAPS = { exposureMode: ["continuous", "manual"], whiteBalanceMode: ["continuous", "manual"], iso: { min: 50, max: 3200 } };
const noSleep = async () => {};

describe("tryLockCameraControls (D-030 #6: Android face going dark at the flash)", () => {
  it("pins exposure time AND ISO (Android AE off makes both manual) and the colour temperature", async () => {
    const { t, applied } = track(ANDROID_CAPS, { exposureTime: 333, iso: 800, colorTemperature: 4800 });
    const r = await tryLockCameraControls(t);
    expect(r).toEqual({ locked: ["AE", "AWB"], supported: true });
    expect(applied).toEqual([{ exposureMode: "manual", exposureTime: 333, iso: 800, whiteBalanceMode: "manual", colorTemperature: 4800 }]);
  });

  it("does not lock AE when the camera has ISO but does not report it (would fall back to a low default)", async () => {
    const { t, applied } = track(ANDROID_CAPS, { exposureTime: 333 });
    await tryLockCameraControls(t);
    expect(applied).toEqual([{ whiteBalanceMode: "manual" }]);
  });

  it("desktop webcam without ISO: exposure time alone is enough", async () => {
    const { t, applied } = track({ exposureMode: ["continuous", "manual"] }, { exposureTime: 156 });
    expect((await tryLockCameraControls(t)).locked).toEqual(["AE"]);
    expect(applied).toEqual([{ exposureMode: "manual", exposureTime: 156 }]);
  });

  it("undoes the lock when it darkens the frame by more than the allowed drop", async () => {
    const { t, applied } = track(ANDROID_CAPS, { exposureTime: 333, iso: 800 });
    const lumas = [120, 120 * (1 - LOCK_MAX_LUMA_DROP) - 5];
    const r = await tryLockCameraControls(t, { measureLuma: () => lumas.shift() ?? null, sleep: noSleep });
    expect(r).toEqual({ locked: [], supported: true, reverted: true });
    expect(applied[1]).toEqual({ exposureMode: "continuous", whiteBalanceMode: "continuous" });
  });

  it("keeps the lock when the frame stays about as bright", async () => {
    const { t, applied } = track(ANDROID_CAPS, { exposureTime: 333, iso: 800 });
    const lumas = [120, 110];
    const r = await tryLockCameraControls(t, { measureLuma: () => lumas.shift() ?? null, sleep: noSleep });
    expect(r).toEqual({ locked: ["AE", "AWB"], supported: true });
    expect(applied).toHaveLength(1);
  });

  it("no camera controls: nothing applied", async () => {
    const { t, applied } = track({}, {});
    expect(await tryLockCameraControls(t)).toEqual({ locked: [], supported: false });
    expect(applied).toEqual([]);
  });
});

const PC_CAPS = { exposureMode: ["continuous", "manual"], whiteBalanceMode: ["continuous", "manual"] };

describe("resetCameraControls / stopCameraTracks (T59: Windows webcam keeps a manual exposure after the track stops)", () => {
  it("at start: a stale manual exposure goes back to continuous, then waits for auto-exposure to settle", async () => {
    const { t, applied } = track(PC_CAPS, { exposureMode: "manual", exposureTime: 20 });
    const slept: number[] = [];
    expect(await resetCameraControls(t, { sleep: async (ms) => void slept.push(ms) })).toBe(true);
    expect(applied).toEqual([{ exposureMode: "continuous", whiteBalanceMode: "continuous" }]);
    expect(slept).toEqual([1000]);
  });

  it("at start: already automatic -> continuous applied anyway (driver state may differ), no wait", async () => {
    const { t, applied } = track(PC_CAPS, { exposureMode: "continuous" });
    const slept: number[] = [];
    expect(await resetCameraControls(t, { sleep: async (ms) => void slept.push(ms) })).toBe(false);
    expect(applied).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it("no exposure controls (fake camera, many phones): nothing applied", async () => {
    const { t, applied } = track({}, {});
    expect(await resetCameraControls(t)).toBe(false);
    expect(applied).toEqual([]);
  });

  /** Fake stream: one video + one audio track; `hang` makes the video's applyConstraints never resolve. */
  function stream(hang = false) {
    const log: string[] = [];
    const video = {
      kind: "video",
      readyState: "live",
      getCapabilities: () => PC_CAPS,
      getSettings: () => ({ exposureMode: "manual" }),
      applyConstraints: (c: MediaTrackConstraints) => {
        log.push(`video:apply:${JSON.stringify(c.advanced![0])}`);
        return hang ? new Promise<void>(() => {}) : Promise.resolve();
      },
      stop: () => log.push("video:stop"),
    };
    const audio = { kind: "audio", readyState: "live", stop: () => log.push("audio:stop") };
    const s = { getTracks: () => [video, audio] } as unknown as MediaStream;
    return { s, log };
  }

  it("on release: video goes back to continuous BEFORE it stops; audio just stops", async () => {
    const { s, log } = stream();
    await stopCameraTracks(s);
    expect(log.indexOf('video:apply:{"exposureMode":"continuous","whiteBalanceMode":"continuous"}')).toBeLessThan(log.indexOf("video:stop"));
    expect(log).toContain("audio:stop");
  });

  it("T64 /record start: reset -> wait for auto-exposure -> lock (never lock straight after the reset)", async () => {
    const { t, applied } = track(PC_CAPS, { exposureMode: "continuous", exposureTime: 156 });
    const events: string[] = [];
    const sleep = async (ms: number) => void events.push(`sleep:${ms}:after${applied.length}`);
    const r = await settleAndLockCamera(t, {} as HTMLVideoElement, { sleep, measureLuma: () => 120 });
    expect(applied[0]).toEqual({ exposureMode: "continuous", whiteBalanceMode: "continuous" });
    expect(events[0]).toBe("sleep:1000:after1"); // waited after the reset, before the lock
    expect(applied[1]).toMatchObject({ exposureMode: "manual", exposureTime: 156 });
    expect(r.locked).toEqual(["AE", "AWB"]);
  });

  it("T64 /record start: a lock that darkens the picture goes back to automatic", async () => {
    const { t, applied } = track(PC_CAPS, { exposureMode: "continuous", exposureTime: 156 });
    const lumas = [110, 25];
    const r = await settleAndLockCamera(t, {} as HTMLVideoElement, { sleep: async () => {}, measureLuma: () => lumas.shift() ?? null });
    expect(r).toEqual({ locked: [], supported: true, reverted: true });
    expect(applied.at(-1)).toEqual({ exposureMode: "continuous", whiteBalanceMode: "continuous" });
  });

  it("on release: a hanging driver never keeps the camera on (bounded wait)", async () => {
    const { s, log } = stream(true);
    await stopCameraTracks(s, 10);
    expect(log).toContain("video:stop");
  });
});
