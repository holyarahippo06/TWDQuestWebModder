# 🧟 TWD Quest Web Modder

A **100% client-side, browser-based** modloader patcher and `.pak` mod manager for **The Walking Dead: Saints & Sinners** (Chapter 1 & Chapter 2: Retribution) on **Meta Quest**.

Plug in your Quest over USB, open the website in a Chromium browser, click **Patch Game**, and drag-and-drop `.pak` mods into `/sdcard/TWDMods/` — **no Java, no `apktool`, no OBB rebuilding, and no files ever leave your computer.**

> **Live Site:** https://holyarahippo06.github.io/TWDQuestWebModder/

---

## Features

- **100% In-Browser via WebUSB + WebADB** (`@yume-chan/adb`) — works directly from Chrome, Edge, Brave, or Opera.
- **Zero-Server APK Patching & Signing** — written in pure TypeScript + WebCrypto (`SubtleCrypto`):
  - Patches binary `AndroidManifest.xml` (`AXML`) to add `MANAGE_EXTERNAL_STORAGE` (and ensures `extractNativeLibs="true"` if disabled).
  - Injects a tiny ~10 KB ARM64 loader (`libtwdmods.so`) via `DT_NEEDED` into `libOVRPlugin.so` (updating `PT_DYNAMIC` + `SHT_DYNAMIC`/`SHT_STRTAB`).
  - Stream-copies unmodified ZIP entries (like the 200+ MB `libUE4.so`) without decompressing/recompressing.
  - Signs the patched APK with **APK Signature Scheme v2** using a consistent self-signed modloader key so future updates install in-place.
- **OBB-Safe Reinstall** — moves `/sdcard/Android/obb/<pkg>` aside on-device before uninstalling/reinstalling so multi-GB OBBs aren't wiped.
- **Built-in Mod Manager** — drag-and-drop `.pak` files, toggle enable/disable (`.pak` ↔ `.pak.disabled`), delete mods, launch the game, and inspect `TWDMods` logcat output right in the browser.

---

## Mod Folders on Quest

Once patched, the game automatically mounts any `.pak` files inside:

| Game | Package | Primary Folder | Fallback Folder |
|------|---------|----------------|-----------------|
| Chapter 1 | `com.SDI.TWD` | `/sdcard/TWDMods/Ch1/` | `/sdcard/Android/data/com.SDI.TWD/files/Mods/` |
| Chapter 2: Retribution | `com.SDI.TWDCH2` | `/sdcard/TWDMods/Ch2/` | `/sdcard/Android/data/com.SDI.TWDCH2/files/Mods/` |

*(Tip: Name patch mods ending in `_P.pak` so Unreal Engine gives them higher mount priority over base game `pakchunk*.pak` files.)*

---

## Quick Start

1. Enable **Developer Mode** & **USB Debugging** on your Meta Quest.
2. Connect your Quest via USB.
   - **Note:** If desktop `adb` is running on your PC, run `adb kill-server` first so Chrome can claim the USB interface.
3. Open **https://holyarahippo06.github.io/TWDQuestWebModder/** in Chrome / Edge / Brave.
4. Click **Connect Quest** and accept the *Allow USB Debugging* prompt inside your headset.
5. Click **Patch Game** on Chapter 1 or Chapter 2.
6. Drag & drop `.pak` mods right onto the game card!

---

## Compatibility & Tested Mods

Because Quest runs **Android (OpenGL ES 3.1 + ASTC)** while PCVR uses **Windows (DirectX + BCn/DXT)**, PCVR mods vary:

- **Works out of the box (early tests on Ch2 Quest 3):**
  - *Japanese Tattoos* — worked as-is.
  - *GodPhone* — mostly works (some features/props still being tested).
- **May need porting / may not work:**
  - *Dog Companion* — did not trigger yet (no crash).
  - Mods that depend on PC-only C++ plugins (e.g. `UE4SS`, `MagicLeapLightEstimation`, `SteamVR`) or incompatible PC-only shaders/textures may need to be stripped or recooked.
- **Chapter 1 status:** Supported by the same `libtwdmods.so` hook; Quest Store build testing is coming soon.

> **Disclaimer:** Always back up your save data before patching. Only patch games you legally own. Because patching re-signs the APK with a custom modloader key, uninstalling/reinstalling once is required when switching from the stock signature (OBBs are moved aside automatically by the tool).

---

## How `libtwdmods.so` Works

Source code is included at [`native/twdmods.c`](native/twdmods.c).

1. Loaded automatically alongside `libOVRPlugin.so` (after `libUE4.so` is already in memory).
2. Resolves `FPakPlatformFile::GetPakFolders`, `FMemory::Malloc`, and `TArray<FString>::ResizeGrow` from `libUE4.so` via `dlsym`.
3. Installs a minimal ARM64 trampoline on `GetPakFolders` to append `/sdcard/TWDMods/<Ch1|Ch2>/` and `/sdcard/Android/data/<pkg>/files/Mods/` so Unreal Engine's own `MountAllPakFiles` discovers, sorts, and mounts mod `.pak` files automatically.

### Building `libtwdmods.so` (optional)
```bash
aarch64-linux-android29-clang -shared -fPIC -O2 -Wall native/twdmods.c -o public/libtwdmods.so -llog -ldl
```

---

## Development

```bash
npm install
npm run dev      # Local dev server (http://localhost:5173)
npm run build    # Static production build into dist/
```

Note: `src/apk/signing_key.ts` holds a shared self-signed modloader key used solely so patched APKs keep a consistent signing identity across updates. Do **not** reuse it for sensitive or production Android apps.

---

## License

[MIT](LICENSE)
