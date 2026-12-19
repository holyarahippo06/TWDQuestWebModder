import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { patchAndSignTwdApk } from "../apk/zip_patcher";

export interface TwdGameDef {
  id: "ch1" | "ch2";
  title: string;
  subtitle: string;
  pkg: string;
  modDir: string;
  fallbackModDir: string;
}

export const TWD_GAMES: TwdGameDef[] = [
  {
    id: "ch1",
    title: "TWD: Saints & Sinners",
    subtitle: "Chapter 1",
    pkg: "com.SDI.TWD",
    modDir: "/sdcard/TWDMods/Ch1",
    fallbackModDir: "/sdcard/Android/data/com.SDI.TWD/files/Mods",
  },
  {
    id: "ch2",
    title: "TWD: Saints & Sinners",
    subtitle: "Chapter 2: Retribution",
    pkg: "com.SDI.TWDCH2",
    modDir: "/sdcard/TWDMods/Ch2",
    fallbackModDir: "/sdcard/Android/data/com.SDI.TWDCH2/files/Mods",
  },
];

export interface GameStatus {
  def: TwdGameDef;
  installed: boolean;
  apkPath: string;
  modded: boolean;
  hasAllFilesPerm: boolean;
  mods: ModEntry[];
}

export interface ModEntry {
  name: string;
  size: number;
  enabled: boolean;
}

function bytesToStream(
  bytes: Uint8Array,
  onProgress?: (sent: number, total: number) => void
): ReadableStream<Uint8Array> {
  const CHUNK = 512 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + CHUNK, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
      onProgress?.(offset, bytes.length);
    },
  });
}

export class QuestSession {
  public adb: Adb;
  public serial: string;
  public model: string;

  private constructor(adb: Adb, serial: string, model: string) {
    this.adb = adb;
    this.serial = serial;
    this.model = model;
  }

  static isWebUsbSupported(): boolean {
    return typeof navigator !== "undefined" && !!navigator.usb && !!AdbDaemonWebUsbDeviceManager.BROWSER;
  }

  static async connect(onLog: (msg: string) => void): Promise<QuestSession> {
    const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!manager) throw new Error("WebUSB is not supported in this browser. Use Chrome, Edge, or Brave.");

    onLog("Opening USB device picker — select your Quest headset...");
    const device = await manager.requestDevice();
    if (!device) throw new Error("No device selected.");

    onLog(`Connecting to ${device.serial} (put on headset & click Allow USB Debugging if prompted)...`);
    const connection = await device.connect();
    const credentialStore = new AdbWebCredentialStore("TWDQuestWebModder");
    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial,
      connection,
      credentialStore,
    });
    const adb = new Adb(transport);
    const model = (await QuestSession.runShell(adb, "getprop ro.product.model")).trim() || "Meta Quest";
    onLog(`Connected to ${model} (${device.serial})`);
    return new QuestSession(adb, device.serial, model);
  }

  static async runShell(adb: Adb, cmd: string): Promise<string> {
    return await adb.subprocess.noneProtocol.spawnWaitText(cmd);
  }

  async shell(cmd: string): Promise<string> {
    return await QuestSession.runShell(this.adb, cmd);
  }

  async disconnect(): Promise<void> {
    await this.adb.close();
  }

  async getGameStatus(def: TwdGameDef): Promise<GameStatus> {
    const pmOut = (await this.shell(`pm path ${def.pkg}`)).trim();
    const line = pmOut.split(/\r?\n/).find((l) => l.startsWith("package:"));
    if (!line) {
      return { def, installed: false, apkPath: "", modded: false, hasAllFilesPerm: false, mods: [] };
    }
    const apkPath = line.slice("package:".length).trim();
    const appDir = apkPath.substring(0, apkPath.lastIndexOf("/"));

    const soCheck = (await this.shell(`ls "${appDir}/lib/arm64/libtwdmods.so" 2>/dev/null || echo MISSING`)).trim();
    const modded = !soCheck.includes("MISSING");

    const permOut = await this.shell(`appops get ${def.pkg} MANAGE_EXTERNAL_STORAGE`);
    const hasAllFilesPerm = permOut.includes("allow");

    const mods = await this.listMods(def);
    return { def, installed: true, apkPath, modded, hasAllFilesPerm, mods };
  }

  async listMods(def: TwdGameDef): Promise<ModEntry[]> {
    const sync = await this.adb.sync();
    try {
      const entries = await sync.readdir(def.modDir);
      return entries
        .filter((e) => e.name.endsWith(".pak") || e.name.endsWith(".pak.disabled"))
        .map((e) => ({
          name: e.name,
          size: Number(e.size),
          enabled: e.name.endsWith(".pak"),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    } finally {
      await sync.dispose();
    }
  }

  async grantStoragePerm(def: TwdGameDef): Promise<void> {
    await this.shell(`appops set ${def.pkg} MANAGE_EXTERNAL_STORAGE allow`);
    await this.shell(`mkdir -p "${def.modDir}" "${def.fallbackModDir}"`);
  }

  async uploadMod(
    def: TwdGameDef,
    file: File,
    onProgress?: (pct: number, label: string) => void
  ): Promise<void> {
    let fname = file.name.replace(/[^A-Za-z0-9._\-]/g, "_");
    if (!fname.toLowerCase().endsWith(".pak")) {
      throw new Error(`'${file.name}' is not a .pak file`);
    }
    await this.shell(`mkdir -p "${def.modDir}"`);
    const data = new Uint8Array(await file.arrayBuffer());
    const sync = await this.adb.sync();
    try {
      await sync.write({
        filename: `${def.modDir}/${fname}`,
        file: bytesToStream(data, (sent, total) => {
          onProgress?.(Math.round((sent / total) * 100), `Uploading ${fname} (${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`);
        }),
      });
    } finally {
      await sync.dispose();
    }
  }

  async toggleMod(def: TwdGameDef, entry: ModEntry): Promise<void> {
    const newName = entry.enabled ? `${entry.name}.disabled` : entry.name.replace(/\.disabled$/, "");
    await this.shell(`mv "${def.modDir}/${entry.name}" "${def.modDir}/${newName}"`);
  }

  async deleteMod(def: TwdGameDef, entry: ModEntry): Promise<void> {
    await this.shell(`rm -f "${def.modDir}/${entry.name}"`);
  }

  async launchGame(def: TwdGameDef): Promise<void> {
    await this.shell(`am start -n ${def.pkg}/com.epicgames.ue4.GameActivity`);
  }

  async readModLog(): Promise<string> {
    const out = await this.shell(`logcat -d -s TWDMods`);
    return out.trim() || "(No TWDMods log entries yet — launch the game first!)";
  }

  async patchGame(
    status: GameStatus,
    onLog: (msg: string) => void,
    onProgress: (pct: number, label: string) => void
  ): Promise<void> {
    const { def, apkPath } = status;
    const obbPath = `/sdcard/Android/obb/${def.pkg}`;
    const obbBak = `/sdcard/twd_obb_bak_${def.id}`;
    const tmpApk = `/data/local/tmp/twd_patched_${def.id}.apk`;

    onProgress(5, "Fetching libtwdmods.so...");
    onLog("Fetching precompiled libtwdmods.so...");
    const resp = await fetch("./libtwdmods.so");
    if (!resp.ok) throw new Error(`Failed to load libtwdmods.so (${resp.status})`);
    const libTwdMods = new Uint8Array(await resp.arrayBuffer());

    // 1. Pull base.apk from Quest
    onProgress(10, "Pulling base.apk from Quest...");
    onLog(`Pulling ${apkPath} ...`);
    const sizeOut = (await this.shell(`stat -c%s "${apkPath}"`)).trim();
    const expectedSize = parseInt(sizeOut, 10) || 1;
    const chunks: Uint8Array[] = [];
    let pulled = 0;

    const syncPull = await this.adb.sync();
    try {
      const reader = syncPull.read(apkPath).getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        pulled += value.length;
        const pct = 10 + Math.min(35, Math.round((pulled / expectedSize) * 35));
        onProgress(pct, `Pulling base.apk (${(pulled / 1048576).toFixed(1)} MB)`);
      }
    } finally {
      await syncPull.dispose();
    }

    const apkBytes = new Uint8Array(pulled);
    let pos = 0;
    for (const c of chunks) {
      apkBytes.set(c, pos);
      pos += c.length;
    }

    // 2. Patch & sign entirely in browser memory
    onProgress(50, "Patching & signing APK in browser...");
    const patchedApk = await patchAndSignTwdApk(apkBytes, libTwdMods, (m) => {
      onLog(m);
      onProgress(60, m);
    });
    onLog(`Patched & signed APK size: ${(patchedApk.length / 1048576).toFixed(1)} MB`);

    // 3. Push patched APK to /data/local/tmp first (before uninstalling anything!)
    onProgress(65, "Pushing patched APK to Quest...");
    const syncPush = await this.adb.sync();
    try {
      await syncPush.write({
        filename: tmpApk,
        file: bytesToStream(patchedApk, (sent, total) => {
          const pct = 65 + Math.round((sent / total) * 20);
          onProgress(pct, `Uploading patched APK (${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`);
        }),
      });
    } finally {
      await syncPush.dispose();
    }

    // 4. Backup OBBs on-device, uninstall stock (if not already our signing key), install patched, restore OBBs
    onProgress(88, "Installing patched APK (safeguarding OBBs)...");
    const tryUpdate = await this.shell(`pm install -r "${tmpApk}"`);
    if (tryUpdate.includes("Success")) {
      onLog("Updated APK in-place!");
    } else {
      onLog(`In-place update skipped (${tryUpdate.trim()}). Moving OBBs aside & reinstalling...`);
      await this.shell(`rm -rf "${obbBak}" && if [ -d "${obbPath}" ]; then mv "${obbPath}" "${obbBak}"; fi`);
      const uninst = await this.shell(`pm uninstall ${def.pkg}`);
      onLog(`Uninstall: ${uninst.trim()}`);
      const inst = await this.shell(`pm install "${tmpApk}"`);
      onLog(`Install: ${inst.trim()}`);
      if (!inst.includes("Success")) {
        // Restore OBBs even on failure!
        await this.shell(`if [ -d "${obbBak}" ]; then mkdir -p /sdcard/Android/obb && mv "${obbBak}" "${obbPath}"; fi`);
        await this.shell(`rm -f "${tmpApk}"`);
        throw new Error(`Install failed: ${inst.trim()}`);
      }
      await this.shell(`if [ -d "${obbBak}" ]; then mkdir -p /sdcard/Android/obb && mv "${obbBak}" "${obbPath}"; fi`);
    }

    await this.shell(`rm -f "${tmpApk}"`);
    onProgress(96, "Granting storage permissions & creating mod folder...");
    await this.grantStoragePerm(def);
    onProgress(100, "Done! ModLoader installed.");
    onLog(`✓ ${def.title} (${def.subtitle}) is now modded! Drop .pak files into ${def.modDir}/`);
  }
}
