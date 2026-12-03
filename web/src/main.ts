import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { AdbScrcpyClient, AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import { Int16PcmPlayer } from "@yume-chan/pcm-player";
import {
  AndroidKeyCode, AndroidKeyEventAction, AndroidKeyEventMeta, AndroidMotionEventAction,
  AndroidScreenPowerMode, DefaultServerPath, ScrcpyNewDisplay, ScrcpyPointerId,
} from "@yume-chan/scrcpy";
import { WebCodecsVideoDecoder, WebGLVideoFrameRenderer } from "@yume-chan/scrcpy-decoder-webcodecs";
import type { ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import { ReadableStream, TransformStream, WritableStream } from "@yume-chan/stream-extra";
import serverUrl from "./server.bin?url";

const APP = "app.wowforever";
const params = new URLSearchParams(location.search);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("screen");
const btnConnect = $<HTMLButtonElement>("connect");
const btnPlay = $<HTMLButtonElement>("play");
const chkScreenOff = $<HTMLInputElement>("screenoff");
const btnImport = $<HTMLButtonElement>("import");
const chkAddons = $<HTMLInputElement>("addons");
const status = (s: string) => ($("status").textContent = s);

const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
const credentials = new AdbWebCredentialStore("wow2pc");

type Client = AdbScrcpyClient<AdbScrcpyOptionsLatest<true>>;
let adb: Adb | undefined;
let client: Client | undefined;
let player: Int16PcmPlayer | undefined;
let vw = 0, vh = 0;
let busy = false;

// PC mode: the phone's own screen shows nothing useful, so it is off by default (less heat and battery).
chkScreenOff.checked = !params.has("mirror");
try { const v = localStorage.getItem("screenoff"); if (v !== null) chkScreenOff.checked = v === "1"; } catch {}

async function connect(device: AdbDaemonWebUsbDevice) {
  if (busy || client) return;
  busy = true;
  try {
    status("Connecting… (if the phone asks, tap Allow)");
    const connection = await device.connect();
    const transport = await AdbDaemonTransport.authenticate({ serial: device.serial, connection, credentialStore: credentials });
    adb = new Adb(transport);
    status("Starting stream…");
    const bin = new Uint8Array(await (await fetch(serverUrl)).arrayBuffer());
    await AdbScrcpyClient.pushServer(adb, new ReadableStream({ start(c) { c.enqueue(bin); c.close(); } }));
    const options = new AdbScrcpyOptionsLatest({
      videoCodec: (params.get("codec") as "h264" | "h265" | "av1") ?? "h264",
      videoBitRate: Number(params.get("bitrate") ?? 8) * 1_000_000,
      maxFps: Number(params.get("fps") ?? 60),
      maxSize: Number(params.get("size") ?? 0),
      // PC mode: the game gets its own 16:9 (monitor-shaped) display instead of the phone's screen. The PC fork of
      // WoW Forever sees that display and switches to the PC interface. ?mirror=1 shows the phone's screen instead.
      ...(params.has("mirror") ? {} : { newDisplay: new ScrcpyNewDisplay(...pcDisplaySize(), 240), vdSystemDecorations: false, vdDestroyContent: false }),
      audio: true,
      audioCodec: "raw",
      stayAwake: true,
      powerOffOnClose: false,
    });
    client = await AdbScrcpyClient.start(adb, DefaultServerPath, options);
    void client.output.pipeTo(new WritableStream({ write: (l) => console.log("[scrcpy]", l) })).catch(() => {});

    const video = await client.videoStream;
    const decoder = new WebCodecsVideoDecoder({ codec: video.metadata.codec, renderer: new WebGLVideoFrameRenderer(canvas) });
    decoder.sizeChanged(({ width, height }) => { vw = width; vh = height; });
    void video.stream.pipeThrough(lagGuard(decoder)).pipeTo(decoder.writable).catch(() => {});

    const audio = await client.audioStream;
    if (audio?.type === "success") {
      void audio.stream.pipeTo(new WritableStream({
        write(p) { if (p.type === "data" && player) player.feed(new Int16Array(p.data.slice().buffer)); },
      })).catch(() => {});
    }

    // The mouse must exist before the game starts: the game looks for a real mouse when it launches.
    await createHidMouse();
    // Restart so the game starts on (and configures itself for) the stream's display.
    await client.controller!.startApp(APP, { forceStop: true });
    if (chkScreenOff.checked) setTimeout(() => client?.controller?.setScreenPowerMode(AndroidScreenPowerMode.Off), 1500);

    document.body.classList.add("streaming");
    btnPlay.disabled = false;
    btnImport.disabled = false;
    btnConnect.disabled = true;
    status(`Streaming ${device.name}. Click Play fullscreen (or the picture) to start sound and grab the mouse and keys.`);
    void client.exited.then(() => cleanup("Stream ended. Reconnect the phone or click Connect phone."));
  } catch (e) {
    console.error(e);
    const msg = e instanceof AdbDaemonWebUsbDevice.DeviceBusyError
      ? "Phone is busy: close any other ADB program on this PC (adb, scrcpy, Android Studio, other tabs) and reconnect."
      : `Couldn't connect: ${(e as Error).message ?? e}`;
    await cleanup(msg);
  } finally {
    busy = false;
  }
}

async function cleanup(msg: string) {
  const c = client; client = undefined;
  try { await c?.close(); } catch {}
  try { await adb?.close(); } catch {}
  adb = undefined;
  await player?.stop().catch(() => {}); player = undefined;
  document.body.classList.remove("streaming", "playing");
  btnPlay.disabled = true;
  btnImport.disabled = true;
  btnConnect.disabled = false;
  status(msg);
}

async function play() {
  if (!client) return;
  if (!player) { player = new Int16PcmPlayer(48000, 2); await player.start(); }
  try {
    await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    await (navigator as any).keyboard?.lock?.();
  } catch {}
  canvas.focus();
  lockPointer();
}

document.addEventListener("fullscreenchange", () => {
  document.body.classList.toggle("playing", !!document.fullscreenElement);
  if (!document.fullscreenElement) (navigator as any).keyboard?.unlock?.();
});

// ---- Mouse ----
// Default: a virtual USB mouse on the phone (scrcpy UHID). WoW Forever only takes mouse input from a real mouse, which
// it captures and reads as relative movement, so this behaves exactly like plugging a mouse into the phone (camera
// turning with right-drag included). The PC cursor is locked to the picture while playing; Esc releases it.
// ?mouse=sdk sends absolute pointer events instead (works in Android apps, not in the game).
const MOUSE_ID = 2;
const uhidMouse = params.get("mouse") !== "sdk";
// scrcpy's mouse report descriptor: 5 buttons, X, Y and wheel as signed bytes.
const MOUSE_DESCRIPTOR = new Uint8Array([
  0x05, 0x01, 0x09, 0x02, 0xa1, 0x01, 0x09, 0x01, 0xa1, 0x00,
  0x05, 0x09, 0x19, 0x01, 0x29, 0x05, 0x15, 0x00, 0x25, 0x01, 0x95, 0x05, 0x75, 0x01, 0x81, 0x02,
  0x95, 0x01, 0x75, 0x03, 0x81, 0x01,
  0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x09, 0x38, 0x15, 0x81, 0x25, 0x7f, 0x75, 0x08, 0x95, 0x03, 0x81, 0x06,
  0xc0, 0xc0,
]);
let hidButtons = 0;
async function createHidMouse() {
  if (!uhidMouse || !client?.controller) return;
  await client.controller.uHidCreate({ id: MOUSE_ID, vendorId: 0, productId: 0, name: "scrcpy", data: MOUSE_DESCRIPTOR });
}
// Every report waits for the phone over USB, and the mouse reports far faster than that, so sending each one would
// pile up a growing backlog (input delay). Instead only one report is in flight: movement made meanwhile is added
// up into the next one. A button change starts a new report, so no click is ever merged away.
type Report = { buttons: number; dx: number; dy: number; wheel: number };
const reports: Report[] = [];
let sending = false;
function hidReport(dx: number, dy: number, wheel = 0) {
  const last = reports[reports.length - 1];
  if (last && last.buttons === hidButtons) { last.dx += dx; last.dy += dy; last.wheel += wheel; }
  else reports.push({ buttons: hidButtons, dx, dy, wheel });
  if (!sending) void flushReports();
}
async function flushReports() {
  sending = true;
  try {
    let r: Report | undefined;
    while ((r = reports.shift()) && client?.controller) {
      // Signed bytes: split big moves. DOM button bits match HID's (left, right, middle, back, forward).
      do {
        const clamp = (v: number) => Math.max(-127, Math.min(127, v));
        const x = clamp(r.dx), y = clamp(r.dy), w = clamp(r.wheel);
        r.dx -= x; r.dy -= y; r.wheel -= w;
        await client.controller.uHidInput({ id: MOUSE_ID, data: new Uint8Array([r.buttons & 0x1f, x & 0xff, y & 0xff, w & 0xff]) });
      } while (r.dx || r.dy || r.wheel);
    }
  } catch {
    reports.length = 0;
  } finally {
    sending = false;
  }
}
const locked = () => document.pointerLockElement === canvas;
function lockPointer() {
  if (!uhidMouse || locked()) return;
  // unadjustedMovement: raw mouse movement without the OS's pointer acceleration, like a game on the PC.
  const c = canvas as any;
  void Promise.resolve(c.requestPointerLock({ unadjustedMovement: true })).catch(() => c.requestPointerLock());
}

function point(e: MouseEvent) {
  const r = canvas.getBoundingClientRect();
  const s = Math.min(r.width / vw, r.height / vh);
  const x = (e.clientX - r.left - (r.width - vw * s) / 2) / s;
  const y = (e.clientY - r.top - (r.height - vh * s) / 2) / s;
  return { pointerX: Math.max(0, Math.min(vw, x)), pointerY: Math.max(0, Math.min(vh, y)), videoWidth: vw, videoHeight: vh };
}
const BTN = [1, 4, 2, 8, 16]; // DOM button index -> Android button bit
function touch(e: MouseEvent, action: AndroidMotionEventAction, actionButton = 0) {
  if (!client?.controller || !vw) return;
  void client.controller.injectTouch({
    action, pointerId: ScrcpyPointerId.Mouse, ...point(e),
    pressure: e.buttons ? 1 : 0, actionButton, buttons: e.buttons,
  });
}
canvas.addEventListener("mousedown", (e) => {
  e.preventDefault(); canvas.focus();
  if (!document.body.classList.contains("playing") && !player) { void play(); }
  if (!uhidMouse) return touch(e, AndroidMotionEventAction.Down, BTN[e.button] ?? 0);
  if (!locked()) return lockPointer(); // the first click only grabs the mouse
  hidButtons = e.buttons; hidReport(0, 0);
});
window.addEventListener("mouseup", (e) => {
  if (!client) return;
  if (!uhidMouse) return touch(e, AndroidMotionEventAction.Up, BTN[e.button] ?? 0);
  if (locked() || hidButtons) { hidButtons = e.buttons; hidReport(0, 0); }
});
canvas.addEventListener("mousemove", (e) => {
  if (!uhidMouse) return touch(e, e.buttons ? AndroidMotionEventAction.Move : AndroidMotionEventAction.HoverMove);
  if (locked() && (e.movementX || e.movementY)) hidReport(e.movementX, e.movementY);
});
document.addEventListener("pointerlockchange", () => {
  if (!locked() && hidButtons) { hidButtons = 0; hidReport(0, 0); } // don't leave a button held down
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("auxclick", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (!client?.controller || !vw) return;
  if (uhidMouse) { if (locked() && e.deltaY) hidReport(0, 0, e.deltaY < 0 ? 1 : -1); return; }
  const k = e.deltaMode === 0 ? 1 / 100 : 1;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  void client.controller.injectScroll({ ...point(e), scrollX: clamp(-e.deltaX * k), scrollY: clamp(-e.deltaY * k), buttons: e.buttons });
}, { passive: false });

// ---- Keyboard: physical key codes mapped to Android key codes ----
const pressed = new Set<number>();
function meta(e: KeyboardEvent) {
  let m = 0;
  if (e.shiftKey) m |= AndroidKeyEventMeta.Shift | AndroidKeyEventMeta.ShiftLeft;
  if (e.ctrlKey) m |= AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft;
  if (e.altKey) m |= AndroidKeyEventMeta.Alt | AndroidKeyEventMeta.AltLeft;
  if (e.metaKey) m |= AndroidKeyEventMeta.Meta | AndroidKeyEventMeta.MetaLeft;
  if (e.getModifierState("CapsLock")) m |= AndroidKeyEventMeta.CapsLock;
  if (e.getModifierState("NumLock")) m |= AndroidKeyEventMeta.NumLock;
  return m as AndroidKeyEventMeta;
}
const keyRepeat = params.has("keyrepeat");
function key(e: KeyboardEvent, action: AndroidKeyEventAction) {
  if (!client?.controller || !document.body.classList.contains("streaming")) return;
  const code = (AndroidKeyCode as Record<string, number>)[e.code];
  if (code === undefined) return;
  e.preventDefault();
  // Held keys are already held in the game; auto-repeat only floods the phone with events that queue up
  // (you let go of W and keep running). ?keyrepeat=1 sends them anyway.
  if (e.repeat && !keyRepeat) return;
  if (action === AndroidKeyEventAction.Down) pressed.add(code); else pressed.delete(code);
  void client.controller.injectKeyCode({ action, keyCode: code as AndroidKeyCode, repeat: e.repeat ? 1 : 0, metaState: meta(e) });
}
window.addEventListener("keydown", (e) => key(e, AndroidKeyEventAction.Down));
window.addEventListener("keyup", (e) => key(e, AndroidKeyEventAction.Up));
window.addEventListener("blur", () => {
  for (const code of pressed) void client?.controller?.injectKeyCode({ action: AndroidKeyEventAction.Up, keyCode: code as AndroidKeyCode, repeat: 0, metaState: 0 as AndroidKeyEventMeta });
  pressed.clear();
});

// When the picture falls behind (the phone or this PC can't keep up for a moment), everything starts to look
// "queued". Ask the phone for a fresh keyframe: the decoder then drops its backlog and the picture is live again.
function lagGuard(decoder: WebCodecsVideoDecoder) {
  let lagFloor = Infinity, fed = 0, outBase = 0, lastReset = 0;
  const outputs = () => decoder.framesRendered + decoder.framesSkipped;
  return new TransformStream<ScrcpyMediaStreamPacket, ScrcpyMediaStreamPacket>({
    transform(p, c) {
      c.enqueue(p);
      if (p.type !== "data") return;
      const now = performance.now();
      if (p.keyframe) { fed = 0; outBase = outputs(); }
      fed++;
      // Arrival delay relative to the best seen so far: grows when frames pile up on the phone or the cable.
      const lag = p.pts === undefined ? 0 : now - Number(p.pts) / 1000;
      lagFloor = Math.min(lagFloor, lag);
      // Frames handed to the decoder that haven't come out yet (only counts while the page is drawing).
      const backlog = document.visibilityState === "visible" ? fed - (outputs() - outBase) : 0;
      if ((lag - lagFloor > 150 || backlog > 10) && now - lastReset > 2000) {
        lastReset = now;
        void client?.controller?.resetVideo();
      }
    },
  });
}

function pcDisplaySize(): [number, number] {
  const [w, h] = (params.get("vd") ?? "").split("x").map(Number);
  if (w > 0 && h > 0) return [w, h];
  const aspect = Math.max(screen.width, screen.height) / Math.min(screen.width, screen.height);
  return [Math.round((1080 * aspect) / 8) * 8, 1080];
}

// ---- Copy the UI (action bars, keybinds, macros, add-on settings, UI scale) from the PC's own WoW install ----
const shell = (cmd: string) => adb!.subprocess.noneProtocol.spawnWaitText(cmd);
const bytesStream = (b: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(b); c.close(); } });

async function phoneGameRoot() {
  const found = await shell(
    `for d in '/storage/emulated/0/WoW Forever' /storage/*/'WoW Forever'; do [ -d "$d/_forever_" ] && echo "$d" && break; done;` +
    ` find /storage/emulated/0 -maxdepth 3 -type d -name _forever_ 2>/dev/null | head -n 1 | sed 's#/_forever_$##'`);
  return found.split("\n").map((l) => l.trim()).find(Boolean);
}

async function* walk(dir: any, prefix = ""): AsyncGenerator<[string, File]> {
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "file") yield [prefix + name, await handle.getFile()];
    else yield* walk(handle, `${prefix}${name}/`);
  }
}

async function importFromPc() {
  const picker = (window as any).showDirectoryPicker;
  if (!adb || !picker) return;
  let dir: any;
  try { dir = await picker({ id: "wow-pc", mode: "read" }); } catch { return; }
  try {
    if (dir.name !== "_forever_") dir = await dir.getDirectoryHandle("_forever_");
    const wtf = await dir.getDirectoryHandle("WTF");
    const account = await wtf.getDirectoryHandle("Account");
    const root = await phoneGameRoot();
    if (!root || root.includes("'")) throw new Error("couldn't find the WoW Forever folder on the phone");
    const remote = `${root}/_forever_`;
    btnImport.disabled = true;
    status("Closing the game on the phone…");
    await shell(`am force-stop ${APP}`);
    await shell(`cd '${remote}/WTF' && [ -d Account ] && cp -r Account Account.backup-$(date +%Y%m%d-%H%M%S)`);

    const sync = await adb.sync();
    let n = 0;
    const put = async (path: string, data: Uint8Array) => {
      await sync.write({ filename: path, file: bytesStream(data) });
      if (++n % 25 === 0) status(`Copying from PC… ${n} files`);
    };
    try {
      // UI scale lives in the PC's Config.wtf; the phone app applies it to PC mode only.
      const cfg = await (await (await wtf.getFileHandle("Config.wtf")).getFile()).text();
      const ui = cfg.split(/\r?\n/).filter((l: string) => /^SET (uiScale|useUiScale) /i.test(l));
      if (ui.length) await put(`${remote}/WTF/wowforever-pc-import.cvars`, new TextEncoder().encode(ui.join("\n") + "\n"));
    } catch {}
    for await (const [path, file] of walk(account)) {
      await put(`${remote}/WTF/Account/${path}`, new Uint8Array(await file.arrayBuffer()));
    }
    if (chkAddons.checked) {
      const addons = await (await dir.getDirectoryHandle("Interface")).getDirectoryHandle("AddOns");
      for await (const [path, file] of walk(addons)) {
        await put(`${remote}/Interface/AddOns/${path}`, new Uint8Array(await file.arrayBuffer()));
      }
    }
    await sync.dispose();
    await client?.controller?.startApp(APP, { forceStop: true });
    status(`Copied ${n} files from the PC (the phone's old settings are kept in WTF/Account.backup-…). Restarting the game.`);
  } catch (e) {
    console.error(e);
    status(`Copy failed: ${(e as Error).message}. Pick the PC's World of Warcraft\\_forever_ folder.`);
  } finally {
    btnImport.disabled = !client;
  }
}

// ---- UI + auto-connect ----
btnImport.addEventListener("click", () => void importFromPc());
chkScreenOff.addEventListener("change", () => {
  try { localStorage.setItem("screenoff", chkScreenOff.checked ? "1" : "0"); } catch {}
  void client?.controller?.setScreenPowerMode(chkScreenOff.checked ? AndroidScreenPowerMode.Off : AndroidScreenPowerMode.Normal);
});
btnPlay.addEventListener("click", () => void play());
btnConnect.addEventListener("click", async () => {
  if (!manager) return;
  const d = await manager.requestDevice().catch(() => undefined);
  if (d) await connect(d);
});

async function autoConnect() {
  if (!manager || client || busy) return;
  const [d] = await manager.getDevices();
  if (d) await connect(d);
}

if (!manager || !("VideoDecoder" in window)) {
  btnConnect.disabled = true;
  status("This browser can't do it. Open this page in Chrome or Edge (and make sure WebUSB isn't blocked by your organisation).");
} else {
  navigator.usb.addEventListener("connect", () => setTimeout(autoConnect, 1000));
  navigator.usb.addEventListener("disconnect", () => { if (client) void cleanup("Phone unplugged. Plug it back in to resume."); });
  void autoConnect();
}
