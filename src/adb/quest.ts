import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { patchAndSignApk } from "../apk/zip_patcher";

export interface GameDef {
  id: "ch1" | "ch2" | "re4";
  title: string;
  subtitle: string;
  pkg: string;
  modDir: string;
  fallbackModDir: string;
  nativeLib: string;
  logTag: string;
}

export type TwdGameDef = GameDef;

export const TWD_GAMES: GameDef[] = [
  {
    id: "ch1",
    title: "TWD: Saints & Sinners",
    subtitle: "Chapter 1",
    pkg: "com.SDI.TWD",
    modDir: "/sdcard/TWDMods/Ch1",
    fallbackModDir: "/sdcard/Android/data/com.SDI.TWD/files/Mods",
    nativeLib: "libtwdmods.so",
    logTag: "TWDMods",
  },
  {
    id: "ch2",
    title: "TWD: Saints & Sinners",
    subtitle: "Chapter 2: Retribution",
    pkg: "com.SDI.TWDCH2",
    modDir: "/sdcard/TWDMods/Ch2",
    fallbackModDir: "/sdcard/Android/data/com.SDI.TWDCH2/files/Mods",
    nativeLib: "libtwdmods.so",
    logTag: "TWDMods",
  },
];

export const RE4_GAME: GameDef = {
  id: "re4",
  title: "Resident Evil 4",
  subtitle: "VR",
  pkg: "com.Armature.VR4",
  modDir: "/sdcard/RE4Mods",
  fallbackModDir: "/sdcard/Android/data/com.Armature.VR4/files/Mods",
  nativeLib: "libre4mods.so",
  logTag: "RE4Mods",
};

export const SUPPORTED_GAMES: GameDef[] = [
  ...TWD_GAMES,
  RE4_GAME,
];

export interface GameStatus {
  def: GameDef;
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
    if (typeof navigator === "undefined") {
      return false;
    }

    const nav = navigator as Navigator & {
      usb?: unknown;
    };

    return !!nav.usb && !!AdbDaemonWebUsbDeviceManager.BROWSER;
  }

  static async connect(
    onLog: (msg: string) => void
  ): Promise<QuestSession> {
    const manager = AdbDaemonWebUsbDeviceManager.BROWSER;

    if (!manager) {
      throw new Error(
        "WebUSB is not supported in this browser. Use Chrome, Edge, or Brave."
      );
    }

    onLog("Opening USB device picker — select your Quest headset...");

    const device = await manager.requestDevice();

    if (!device) {
      throw new Error("No device selected.");
    }

    onLog(
      `Connecting to ${device.serial} (put on headset & click Allow USB Debugging if prompted)...`
    );

    const connection = await device.connect();

    const credentialStore = new AdbWebCredentialStore(
      "TWDQuestWebModder"
    );

    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial,
      connection,
      credentialStore,
    });

    const adb = new Adb(transport);

    const model =
      (
        await QuestSession.runShell(adb, "getprop ro.product.model")
      ).trim() || "Meta Quest";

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

  async getGameStatus(def: GameDef): Promise<GameStatus> {
    const pmOut = (
      await this.shell(`pm path ${def.pkg}`)
    ).trim();

    const line = pmOut
      .split(/\r?\n/)
      .find((l) => l.startsWith("package:"));

    if (!line) {
      return {
        def,
        installed: false,
        apkPath: "",
        modded: false,
        hasAllFilesPerm: false,
        mods: [],
      };
    }

    const apkPath = line.slice("package:".length).trim();

    const appDir = apkPath.substring(
      0,
      apkPath.lastIndexOf("/")
    );

    const soCheck = (
      await this.shell(
        `ls "${appDir}/lib/arm64/${def.nativeLib}" 2>/dev/null || echo MISSING`
      )
    ).trim();

    const modded = !soCheck.includes("MISSING");

    const permOut = await this.shell(
      `appops get ${def.pkg} MANAGE_EXTERNAL_STORAGE`
    );

    const hasAllFilesPerm = permOut.includes("allow");

    const mods = await this.listMods(def);

    return {
      def,
      installed: true,
      apkPath,
      modded,
      hasAllFilesPerm,
      mods,
    };
  }

  async listMods(def: GameDef): Promise<ModEntry[]> {
    const sync = await this.adb.sync();

    try {
      const entries = await sync.readdir(def.modDir);

      return entries
        .filter(
          (e) =>
            e.name.endsWith(".pak") ||
            e.name.endsWith(".pak.disabled")
        )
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

  async grantStoragePerm(def: GameDef): Promise<void> {
    await this.shell(
      `appops set ${def.pkg} MANAGE_EXTERNAL_STORAGE allow`
    );

    await this.shell(
      `mkdir -p "${def.modDir}" "${def.fallbackModDir}"`
    );
  }

  async uploadMod(
    def: GameDef,
    file: File,
    onProgress?: (pct: number, label: string) => void
  ): Promise<void> {
    const fname = file.name.replace(
      /[^A-Za-z0-9._\-]/g,
      "_"
    );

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
          onProgress?.(
            Math.round((sent / total) * 100),
            `Uploading ${fname} (${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`
          );
        }) as never,
      });
    } finally {
      await sync.dispose();
    }
  }

  async toggleMod(
    def: GameDef,
    entry: ModEntry
  ): Promise<void> {
    const newName = entry.enabled
      ? `${entry.name}.disabled`
      : entry.name.replace(/\.disabled$/, "");

    await this.shell(
      `mv "${def.modDir}/${entry.name}" "${def.modDir}/${newName}"`
    );
  }

  async deleteMod(
    def: GameDef,
    entry: ModEntry
  ): Promise<void> {
    await this.shell(
      `rm -f "${def.modDir}/${entry.name}"`
    );
  }

  async launchGame(def: GameDef): Promise<void> {
    await this.shell(
      `am start -n ${def.pkg}/com.epicgames.ue4.GameActivity`
    );
  }

  async readModLog(def: GameDef): Promise<string> {
    const out = await this.shell(
      `logcat -d -s ${def.logTag}`
    );

    return (
      out.trim() ||
      `(No ${def.logTag} log entries yet — launch the game first!)`
    );
  }

  async patchGame(
    status: GameStatus,
    onLog: (msg: string) => void,
    onProgress: (pct: number, label: string) => void
  ): Promise<void> {
    const { def, apkPath } = status;

    const obbPath = `/sdcard/Android/obb/${def.pkg}`;

    // Use a unique backup path. Never delete an older OBB backup.
    const obbBak = `/sdcard/${def.id}_obb_backup_${Date.now()}`;

    const tmpApk = `/data/local/tmp/${def.id}_patched.apk`;

    onProgress(5, `Fetching ${def.nativeLib}...`);
    onLog(`Fetching precompiled ${def.nativeLib}...`);

    const resp = await fetch(`./${def.nativeLib}`);

    if (!resp.ok) {
      throw new Error(
        `Failed to load ${def.nativeLib} (${resp.status})`
      );
    }

    const nativeLib = new Uint8Array(
      await resp.arrayBuffer()
    );

    // 1. Pull the installed base APK from the Quest.
    onProgress(10, "Pulling base.apk from Quest...");
    onLog(`Pulling ${apkPath} ...`);

    const sizeOut = (
      await this.shell(`stat -c%s "${apkPath}"`)
    ).trim();

    const expectedSize = parseInt(sizeOut, 10) || 1;

    const chunks: Uint8Array[] = [];
    let pulled = 0;

    const syncPull = await this.adb.sync();

    try {
      const reader = syncPull.read(apkPath).getReader();

      while (true) {
        const { value, done } = await reader.read();

        if (done) {
          break;
        }

        chunks.push(value);
        pulled += value.length;

        const pct =
          10 +
          Math.min(
            35,
            Math.round((pulled / expectedSize) * 35)
          );

        onProgress(
          pct,
          `Pulling base.apk (${(pulled / 1048576).toFixed(1)} MB)`
        );
      }
    } finally {
      await syncPull.dispose();
    }

    const apkBytes = new Uint8Array(pulled);

    let pos = 0;

    for (const chunk of chunks) {
      apkBytes.set(chunk, pos);
      pos += chunk.length;
    }

    // 2. Patch and sign in browser memory.
    onProgress(50, "Patching & signing APK in browser...");

    const patchedApk = await patchAndSignApk(
      apkBytes,
      nativeLib,
      def.nativeLib,
      (msg) => {
        onLog(msg);
        onProgress(60, msg);
      }
    );

    onLog(
      `Patched & signed APK size: ${(patchedApk.length / 1048576).toFixed(1)} MB`
    );

    // 3. Push the patched APK to /data/local/tmp.
    onProgress(65, "Pushing patched APK to Quest...");

    const syncPush = await this.adb.sync();

    try {
      await syncPush.write({
        filename: tmpApk,
        file: bytesToStream(patchedApk, (sent, total) => {
          const pct =
            65 + Math.round((sent / total) * 20);

          onProgress(
            pct,
            `Uploading patched APK (${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`
          );
        }) as never,
      });
    } finally {
      await syncPush.dispose();
    }

    // 4. Try an in-place update first.
    onProgress(88, "Installing patched APK...");

    const tryUpdate = await this.shell(
      `pm install -r "${tmpApk}"`
    );

    if (tryUpdate.includes("Success")) {
      onLog("Updated APK in-place.");
    } else {
      onLog(
        `In-place update failed: ${tryUpdate.trim()}`
      );

      onLog(
        "The APK signature may differ. Backing up the complete OBB directory before reinstalling."
      );

      // Preserve the entire OBB directory, including main and patch OBBs.
      const backupResult = await this.shell(
        `if [ -e "${obbBak}" ]; then echo BACKUP_PATH_ALREADY_EXISTS; elif [ -d "${obbPath}" ]; then mv "${obbPath}" "${obbBak}" && echo OBB_BACKUP_CREATED; else echo NO_OBB_DIRECTORY; fi`
      );

      if (backupResult.includes("BACKUP_PATH_ALREADY_EXISTS")) {
        await this.shell(`rm -f "${tmpApk}"`);
        throw new Error(
          `Refusing to overwrite existing OBB backup: ${obbBak}`
        );
      }

      if (
        !backupResult.includes("OBB_BACKUP_CREATED") &&
        !backupResult.includes("NO_OBB_DIRECTORY")
      ) {
        await this.shell(`rm -f "${tmpApk}"`);
        throw new Error(
          `Could not safely back up OBB directory: ${backupResult.trim()}`
        );
      }

      const uninst = await this.shell(
        `pm uninstall ${def.pkg}`
      );

      onLog(`Uninstall: ${uninst.trim()}`);

      const inst = await this.shell(
        `pm install "${tmpApk}"`
      );

      onLog(`Install: ${inst.trim()}`);

      if (!inst.includes("Success")) {
        // Restore the OBB directory even if installation fails.
        await this.shell(
          `if [ -d "${obbBak}" ]; then mkdir -p /sdcard/Android/obb && mv "${obbBak}" "${obbPath}"; fi`
        );

        await this.shell(`rm -f "${tmpApk}"`);

        throw new Error(
          `Install failed: ${inst.trim()}`
        );
      }

      // Restore both OBBs after successful installation.
      if (backupResult.includes("OBB_BACKUP_CREATED")) {
        const restore = await this.shell(
          `mkdir -p /sdcard/Android/obb && mv "${obbBak}" "${obbPath}"`
        );

        onLog(
          `OBB restoration: ${restore.trim() || "command completed"}`
        );
      }
    }

    await this.shell(`rm -f "${tmpApk}"`);

    onProgress(
      96,
      "Granting storage permissions & creating mod folder..."
    );

    await this.grantStoragePerm(def);

    onProgress(100, "Done! ModLoader installed.");

    onLog(
      `✓ ${def.title} (${def.subtitle}) is now modded! Drop .pak files into ${def.modDir}/`
    );
  }
}
