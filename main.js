const { app, BrowserWindow, Menu, shell } = require("electron");
const path = require("path");
const URL_APP = "https://canossapedro983-jpg.github.io/Controle/";

if (!app.requestSingleInstanceLock()) app.quit();

function criar() {
  const win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 420, minHeight: 600,
    backgroundColor: "#0A0A0A", title: "Open Finance", autoHideMenuBar: true,
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true }
  });
  Menu.setApplicationMenu(null);
  win.loadURL(URL_APP);
  win.webContents.on("did-fail-load", (_e, code, _d, url, isMain) => {
    if (isMain && code !== -3 && url.startsWith("http")) win.loadFile(path.join(__dirname, "offline.html"));
  });
  // links externos abrem no navegador; o app fica só no site do Open Finance
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(URL_APP) && !url.startsWith("file://") && !url.includes("supabase.co")) { e.preventDefault(); shell.openExternal(url); }
  });
}
app.whenReady().then(criar);
app.on("second-instance", () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
app.on("window-all-closed", () => app.quit());
