import {
  GameStatus,
  QuestSession,
  SUPPORTED_GAMES,
} from "./adb/quest";

const app = document.getElementById("app")!;

let session: QuestSession | null = null;
let statuses: GameStatus[] = [];
let busy = false;
let progress: { pct: number; label: string } | null = null;

const logs: string[] = [
  "Ready. Plug in your Quest 3 via USB and click Connect Quest.",
];

function log(msg: string) {
  const ts = new Date().toLocaleTimeString();
  logs.push(`[${ts}] ${msg}`);

  if (logs.length > 200) {
    logs.shift();
  }

  render();

  const box = document.getElementById("logbox");

  if (box) {
    box.scrollTop = box.scrollHeight;
  }
}

function setProgress(pct: number, label: string) {
  progress = { pct, label };
  render();
}

async function refresh() {
  if (!session) return;

  const list: GameStatus[] = [];

  for (const def of SUPPORTED_GAMES) {
    list.push(await session.getGameStatus(def));
  }

  statuses = list;
  render();
}

async function withBusy(fn: () => Promise<void>) {
  if (busy) return;

  busy = true;
  render();

  try {
    await fn();
  } catch (err: any) {
    log(`ERROR: ${err?.message || err}`);
  } finally {
    busy = false;
    progress = null;
    render();
  }
}

async function onConnect() {
  await withBusy(async () => {
    session = await QuestSession.connect(log);
    await refresh();
  });
}

async function onDisconnect() {
  await withBusy(async () => {
    await session?.disconnect();

    session = null;
    statuses = [];

    log("Disconnected.");
  });
}

async function onPatch(st: GameStatus) {
  if (!session) return;

  await withBusy(async () => {
    await session!.patchGame(st, log, setProgress);
    await refresh();
  });
}

async function onUploadFiles(
  st: GameStatus,
  files: FileList | File[]
) {
  if (!session) return;

  await withBusy(async () => {
    for (const f of Array.from(files)) {
      log(`Uploading ${f.name} -> ${st.def.modDir}/`);

      await session!.uploadMod(st.def, f, setProgress);

      log(`✓ Installed ${f.name}`);
    }

    await refresh();
  });
}

function esc(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c]!
  );
}

function render() {
  const supported = QuestSession.isWebUsbSupported();

  app.innerHTML = `
    <div class="wrap">
      <header>
        <div>
          <h1>🎮 Quest Web Modder</h1>
          <p class="tagline">
            Install and manage compatible Quest game mods directly from your browser.
          </p>
        </div>

        <div class="actions">
          ${
            session
              ? `
                <button id="btn-refresh" ${busy ? "disabled" : ""}>
                  Refresh
                </button>

                <button id="btn-disconnect" ${busy ? "disabled" : ""}>
                  Disconnect
                </button>
              `
              : `
                <button
                  class="primary"
                  id="btn-connect"
                  ${!supported || busy ? "disabled" : ""}
                >
                  Connect Quest
                </button>
              `
          }
        </div>
      </header>

      ${
        !supported
          ? `
            <div class="banner warn">
              <div>
                <strong>WebUSB not supported.</strong>
                Please open this page in Chrome, Edge, Brave, or Opera
                on HTTPS or <code>localhost</code>.
              </div>
            </div>
          `
          : ""
      }

      ${
        session
          ? `
            <div class="banner">
              <div>
                <strong>Connected:</strong>
                ${esc(session.model)}
                <code>${esc(session.serial)}</code>
              </div>

              <div class="badge green">USB Ready</div>
            </div>
          `
          : ""
      }

      ${
        progress
          ? `
            <div class="progress-box">
              <div class="progress-label">
                ${esc(progress.label)} (${progress.pct}%)
              </div>

              <div class="bar">
                <div style="width:${progress.pct}%"></div>
              </div>
            </div>
          `
          : ""
      }

      ${
        !session
          ? `
            <div class="card">
              <h3 class="card-title">How it works</h3>

              <p class="card-sub">
                100% client-side — your APKs and mods never leave your computer.
              </p>

              <div
                class="empty-hint"
                style="text-align:left; line-height:1.7;"
              >
                1. Enable Developer Mode and USB Debugging on your Quest 3.<br/>
                2. Connect your headset using USB and click
                   <strong>Connect Quest</strong>.<br/>
                3. Select an installed supported game and click
                   <strong>Patch Game</strong>.<br/>
                4. Drag and drop compatible <code>.pak</code> mods
                   into that game's mod directory.
              </div>
            </div>
          `
          : `
            <div class="grid">
              ${statuses
                .map(
                  (st) => `
                    <div class="card">
                      <div class="card-head">
                        <div>
                          <h2 class="card-title">
                            ${esc(st.def.title)}
                          </h2>

                          <p class="card-sub">
                            ${esc(st.def.subtitle)}
                            ·
                            <code>${esc(st.def.pkg)}</code>
                          </p>
                        </div>

                        <span class="badge ${
                          !st.installed
                            ? "muted"
                            : st.modded
                              ? "green"
                              : "amber"
                        }">
                          ${
                            !st.installed
                              ? "Not Installed"
                              : st.modded
                                ? "Modloader Active"
                                : "Unmodded"
                          }
                        </span>
                      </div>

                      ${
                        !st.installed
                          ? `
                            <div class="empty-hint">
                              Game not detected on this headset.
                            </div>
                          `
                          : `
                            <div class="actions">
                              ${
                                !st.modded
                                  ? `
                                    <button
                                      class="primary"
                                      data-patch="${st.def.id}"
                                      ${busy ? "disabled" : ""}
                                    >
                                      Patch Game
                                    </button>
                                  `
                                  : `
                                    <button
                                      class="small"
                                      data-patch="${st.def.id}"
                                      ${busy ? "disabled" : ""}
                                    >
                                      Re-patch
                                    </button>

                                    ${
                                      !st.hasAllFilesPerm
                                        ? `
                                          <button
                                            class="small success"
                                            data-perm="${st.def.id}"
                                            ${busy ? "disabled" : ""}
                                          >
                                            Grant Storage Perm
                                          </button>
                                        `
                                        : ""
                                    }

                                    <button
                                      class="small"
                                      data-launch="${st.def.id}"
                                      ${busy ? "disabled" : ""}
                                    >
                                      Launch
                                    </button>

                                    <button
                                      class="small"
                                      data-log="${st.def.id}"
                                      ${busy ? "disabled" : ""}
                                    >
                                      Check Log
                                    </button>
                                  `
                              }
                            </div>

                            ${
                              st.modded
                                ? `
                                  <div
                                    class="dropzone"
                                    data-drop="${st.def.id}"
                                  >
                                    Drop <code>.pak</code> mod files here
                                    (or click to browse)<br/>

                                    <span class="mod-meta">
                                      Target:
                                      <code>${esc(st.def.modDir)}/</code>
                                    </span>

                                    <input
                                      type="file"
                                      accept=".pak"
                                      multiple
                                      hidden
                                      data-file="${st.def.id}"
                                    />
                                  </div>

                                  <div class="mod-list">
                                    ${
                                      st.mods.length === 0
                                        ? `
                                          <div class="empty-hint">
                                            No mods installed yet.
                                          </div>
                                        `
                                        : st.mods
                                            .map(
                                              (m, i) => `
                                                <div class="mod-row">
                                                  <div>
                                                    <div class="mod-name ${
                                                      m.enabled
                                                        ? ""
                                                        : "disabled"
                                                    }">
                                                      ${esc(m.name)}
                                                    </div>

                                                    <div class="mod-meta">
                                                      ${(m.size / 1048576).toFixed(1)}
                                                      MB ·
                                                      ${
                                                        m.enabled
                                                          ? "Enabled"
                                                          : "Disabled"
                                                      }
                                                    </div>
                                                  </div>

                                                  <div class="actions">
                                                    <button
                                                      class="small"
                                                      data-toggle="${st.def.id}:${i}"
                                                      ${busy ? "disabled" : ""}
                                                    >
                                                      ${
                                                        m.enabled
                                                          ? "Disable"
                                                          : "Enable"
                                                      }
                                                    </button>

                                                    <button
                                                      class="danger"
                                                      data-del="${st.def.id}:${i}"
                                                      ${busy ? "disabled" : ""}
                                                    >
                                                      Delete
                                                    </button>
                                                  </div>
                                                </div>
                                              `
                                            )
                                            .join("")
                                    }
                                  </div>
                                `
                                : `
                                  <div class="empty-hint">
                                    Click <strong>Patch Game</strong>
                                    to enable the external
                                    <code>${esc(st.def.modDir)}/</code>
                                    mod folder.
                                  </div>
                                `
                            }
                          `
                      }
                    </div>
                  `
                )
                .join("")}
            </div>
          `
      }

      <div id="logbox" class="log-box">${logs.map(esc).join("\n")}</div>
    </div>
  `;

  document
    .getElementById("btn-connect")
    ?.addEventListener("click", onConnect);

  document
    .getElementById("btn-disconnect")
    ?.addEventListener("click", onDisconnect);

  document
    .getElementById("btn-refresh")
    ?.addEventListener("click", () => withBusy(refresh));

  for (const st of statuses) {
    document
      .querySelector(`[data-patch="${st.def.id}"]`)
      ?.addEventListener("click", () => onPatch(st));

    document
      .querySelector(`[data-perm="${st.def.id}"]`)
      ?.addEventListener("click", () =>
        withBusy(async () => {
          await session!.grantStoragePerm(st.def);

          log(
            `Granted MANAGE_EXTERNAL_STORAGE for ${st.def.pkg}`
          );

          await refresh();
        })
      );

    document
      .querySelector(`[data-launch="${st.def.id}"]`)
      ?.addEventListener("click", () =>
        withBusy(async () => {
          await session!.launchGame(st.def);

          log(`Launched ${st.def.subtitle}`);
        })
      );

    document
      .querySelector(`[data-log="${st.def.id}"]`)
      ?.addEventListener("click", () =>
        withBusy(async () => {
          log(
            `--- ${st.def.logTag} log ---\n${await session!.readModLog(st.def)}`
          );
        })
      );

    const drop = document.querySelector(
      `[data-drop="${st.def.id}"]`
    ) as HTMLElement | null;

    const fileInput = document.querySelector(
      `[data-file="${st.def.id}"]`
    ) as HTMLInputElement | null;

    if (drop && fileInput) {
      drop.addEventListener("click", () => fileInput.click());

      fileInput.addEventListener("change", () => {
        if (fileInput.files?.length) {
          onUploadFiles(st, fileInput.files);
        }
      });

      drop.addEventListener("dragover", (e) => {
        e.preventDefault();
        drop.classList.add("over");
      });

      drop.addEventListener("dragleave", () => {
        drop.classList.remove("over");
      });

      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");

        if (e.dataTransfer?.files?.length) {
          onUploadFiles(st, e.dataTransfer.files);
        }
      });
    }

    st.mods.forEach((m, i) => {
      document
        .querySelector(`[data-toggle="${st.def.id}:${i}"]`)
        ?.addEventListener("click", () =>
          withBusy(async () => {
            await session!.toggleMod(st.def, m);

            log(
              `${m.enabled ? "Disabled" : "Enabled"} ${m.name}`
            );

            await refresh();
          })
        );

      document
        .querySelector(`[data-del="${st.def.id}:${i}"]`)
        ?.addEventListener("click", () =>
          withBusy(async () => {
            await session!.deleteMod(st.def, m);

            log(`Deleted ${m.name}`);

            await refresh();
          })
        );
    });
  }
}

render();
