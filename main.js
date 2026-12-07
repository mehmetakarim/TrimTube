const SubtleOverlay = require('./subtle-overlay');
const CaptionStyles = require('./renderer/caption-styles');
const PublishPackage = require('./publish-package');
const TranscriptStore = require('./transcript-store');
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn, execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL, fileURLToPath } = require('url');

// macOS'ta GUI/Finder üzerinden başlatıldığında Homebrew ve yerel bin yollarını PATH'e ekle
if (process.platform === 'darwin') {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`;
}

// Beklenmeyen bir hata (ör. bir alt süreç/promise'te öngörülmeyen bir durum)
// artık tüm uygulamayı çökertmesin — Node'un varsayılan davranışı işlenmemiş
// promise reddini/istisnayı fatal sayıp süreci sonlandırmaktır. Loglanır,
// uygulama açık kalır; kullanıcı en kötü ihtimalle o işlemi tekrar dener.
// Paketlenmiş uygulamada ana süreç konsolu görünmez (terminal yok); hatayı
// DevTools'ta (F12) görülebilsin diye render sürecine de ilet.
function reportFatal(label, err) {
  console.error(label, err);
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.send('main-error', `${label} ${err && err.message ? err.message : err}`);
    }
  } catch {}
}
process.on('uncaughtException', (err) => reportFatal('[uncaughtException]', err));
process.on('unhandledRejection', (err) => reportFatal('[unhandledRejection]', err));

// --- Kalıcı ayarlar (userData/settings.json) ---
// electron-store bağımlılığı eklemeden basit bir JSON store. Varsayılan kalite/
// format/klasör, tema ve önbellek limiti burada tutulur. app.whenReady öncesinde
// de okunabilmesi için app.getPath yerine tembel yükleme kullanılır.
const SETTINGS_DEFAULTS = {
  theme: 'system',        // system | light | dark
  cacheLimit: 2,          // önbellekte tutulacak video sayısı (1-10)
  defaultQuality: 'best',
  defaultFormats: ['original'],
  lastFolder: null,
  sidebarOpen: false,     // sol navigasyon menüsü (v1.12.0): kapalı başlar
  geminiModelChain: '', // empty = live discovery with fallback defaults
  geminiTtsChain: '',
  geminiKey: '',          // Faz 14: kullanıcının kendi Gemini API anahtarı (yalnızca yerelde durur)
  elevenKey: '',          // Faz 15: ElevenLabs anahtarı (seslendirme)
  moodVoice: null,        // Faz 15: son seçilen ElevenLabs sesi (voice_id)
  moodTtsProvider: 'gemini', // Faz 15: TTS sağlayıcısı — gemini (varsayılan, ek üyelik gerekmez) | eleven
  moodVoiceGemini: 'Kore', // Faz 15: son seçilen Google (Gemini) sesi
  moodSubtitle: false,    // Faz 15: kurguya altyazı gömme tercihi
  pexelsKey: '',          // Faz 16-B: Pexels API anahtarı (B-Roll stok videoları)
  voiceVideo: null,       // Anlatımlı video: son biçim/ses/tasarım tercihleri
  ytdlpLastCheck: 0,      // v1.17.0: son otomatik yt-dlp güncelleme kontrolü (ms epoch)
  ytdlpVersion: ''        // v1.17.0: bilinen yt-dlp sürümü (Ayarlar'da gösterim)
};
function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
const settingsStore = require('./secure-settings').createStore({ file: settingsPath, safeStorage, defaults: SETTINGS_DEFAULTS });
function loadSettings() { return settingsStore.load(); }
function saveSettings(patch) { try { return settingsStore.save(patch); } catch (err) { try { win?.webContents.send('main-error', 'Ayarlar kaydedilemedi. Güvenli depo erişimini ve disk yazma iznini kontrol edin.'); } catch {} throw err; } }
ipcMain.handle('get-settings', () => ({ ...settingsStore.publicSettings(), appVersion: app.getVersion() }));
ipcMain.handle('set-settings', (e, patch) => { saveSettings(patch); return settingsStore.publicSettings(); });

let win = null;
let currentProc = null;
let cancelRequested = false;

// yt-dlp (PyInstaller/Python) çıktısının Windows'ta UTF-8 olması için
const procEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' };

// Paketlenmiş uygulamada yt-dlp, resources/bin altına gömülür (bkz. scripts/fetch-ytdlp.js
// ve package.json > build.win/mac.extraResources); geliştirme ortamında sistemdeki PATH kullanılır.
//
// v1.17.0 (self-update): yt-dlp YouTube değiştikçe eskirse indirme kırılır. Ancak
// gömülü ikili process.resourcesPath altında SALT-OKUNUR (macOS imzalı bundle /
// Windows Program Files / Linux kök kurulum) — yt-dlp --update-to kendini yerinde
// değiştirdiği için ikili yazılabilir userData/bin'e KOPYALANIP oradan çalıştırılır.
function ytdlpExeName() { return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'; }
function bundledYtdlp() {
  const bundled = path.join(process.resourcesPath, 'bin', ytdlpExeName());
  return fs.existsSync(bundled) ? bundled : null;
}
function writableYtdlpPath() { return path.join(app.getPath('userData'), 'bin', ytdlpExeName()); }

function resolveYtdlp() {
  if (app.isPackaged) {
    // whenReady'de ensureYtdlpWritable yazılabilir kopyayı hazırlar; o ana kadar
    // (ve kopya hazırlanamazsa) gömülü ikiliye düşülür. Dev'de sistem PATH'i.
    const writable = writableYtdlpPath();
    if (fs.existsSync(writable)) return writable;
    const bundled = bundledYtdlp();
    if (bundled) return bundled;
  }
  return 'yt-dlp';
}

// yt-dlp --version'ı ASENKRON okur (v1.18.1). Eskiden spawnSync idi; iki kusur
// vardı: (1) ana süreci (event loop) bloklayıp arayüzü dondururdu, (2) 10 sn
// zaman aşımı yetersizdi. macOS 26 imzasız/notarize-olmayan ikilileri her
// çalıştırmada güvenlik değerlendirmesine soktuğu için standalone yt-dlp'nin
// AÇILMASI bile 20-30 sn sürebiliyor (ölçüldü: 32.87 sn gerçek / 0.8 sn CPU) —
// eski sınırla sürüm okuma hep null dönüyordu.
// --ignore-config: kullanıcının global yt-dlp config'i (varsa) eski ikiliye
// tanımadığı bayrak enjekte edip çökertmesin (self-update sırasında kanıtlandı).
const YTDLP_VERSION_TIMEOUT = 90000;

function ytdlpVersion(exe) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const proc = spawn(exe, ['--ignore-config', '--version'], { windowsHide: true, env: procEnv });
      let out = '';
      const timer = setTimeout(() => { try { proc.kill(); } catch {} finish(null); }, YTDLP_VERSION_TIMEOUT);
      proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
      proc.on('close', () => {
        clearTimeout(timer);
        const v = out.trim().split(/\r?\n/)[0];
        finish(/^\d{4}\.\d{2}\.\d{2}/.test(v) ? v : null);
      });
      proc.on('error', () => { clearTimeout(timer); finish(null); });
    } catch { finish(null); }
  });
}

// Gömülü ikiliyi yazılabilir userData/bin'e hazırlar — YALNIZCA dosya işlemleri
// (hızlı, ~100 ms). yt-dlp ilk çağrılmadan önce YTDLP'nin doğru yolu göstermesi
// gerektiği için bu kısım senkron kalır; pahalı olan sürüm karşılaştırması
// aşağıdaki adoptNewerBundledYtdlp'ye taşındı (v1.18.1 — açılış donmasının
// asıl kaynağı oydu).
function ensureYtdlpWritable() {
  if (!app.isPackaged) return;
  const bundled = bundledYtdlp();
  if (!bundled) return;
  const writable = writableYtdlpPath();
  try {
    fs.mkdirSync(path.dirname(writable), { recursive: true });
    if (!fs.existsSync(writable)) {
      fs.copyFileSync(bundled, writable);
      if (process.platform !== 'win32') fs.chmodSync(writable, 0o755);
    }
    YTDLP = writable;
  } catch (err) {
    console.error('[ytdlp] yazılabilir kopya hazırlanamadı:', err.message);
    // YTDLP resolveYtdlp() ile gömülüye zaten ayarlı kalır
  }
}

// DOWNGRADE KORUMASI (arka planda, açılışı bloklamaz): uygulama güncellemesi
// gömülü ikiliyi tazelemiş olabilir; gömülü sürüm userData kopyasından yeniyse
// üstüne yazılır — asla eskiye düşürülmez. İki sürüm okuması da asenkron.
async function adoptNewerBundledYtdlp() {
  if (!app.isPackaged) return;
  const bundled = bundledYtdlp();
  const writable = writableYtdlpPath();
  if (!bundled || !fs.existsSync(writable)) return;
  try {
    const [vb, vw] = await Promise.all([ytdlpVersion(bundled), ytdlpVersion(writable)]);
    if (vb && vw && vb > vw) {   // tarih-tabanlı sürüm dizesi: string karşılaştırması sıralanabilir
      fs.copyFileSync(bundled, writable);
      if (process.platform !== 'win32') fs.chmodSync(writable, 0o755);
      saveSettings({ ytdlpVersion: vb });
    } else if (vw) {
      saveSettings({ ytdlpVersion: vw });   // Ayarlar ekranı doğru sürümü göstersin
    }
  } catch (err) {
    console.error('[ytdlp] gömülü sürüm karşılaştırması başarısız:', err.message);
  }
}

// ffmpeg, ffmpeg-static paketiyle gömülür — hem geliştirme hem paketlenmiş sürümde
// sistemde kurulu olmasına gerek kalmaz.
function resolveFfmpeg() {
  try {
    return require('ffmpeg-static');
  } catch {
    return 'ffmpeg';
  }
}

// Kişi takibi (tracker): paketlenmiş sürümde PyInstaller ile dondurulmuş ikili
// resources/bin altında gelir (Python kurulumu gerekmez — Faz 10-B); geliştirme
// ortamında sistemdeki python + tracker.py kullanılır. subtitle.py (Whisper)
// hâlâ sistem Python'ı gerektirir (dev bağımlılığı; frozen kapsamı dışında).
function resolvePython() {
  const local = path.join(__dirname, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!app.isPackaged && fs.existsSync(local)) return local;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function resolveTracker() {
  if (app.isPackaged) {
    const exe = process.platform === 'win32' ? 'tracker.exe' : 'tracker';
    const bundled = path.join(process.resourcesPath, 'bin', exe);
    if (fs.existsSync(bundled)) return { cmd: bundled, prefix: [] };
  }
  const py = resolvePython();
  return { cmd: py, prefix: [path.join(__dirname, 'tracker.py')] };
}

let YTDLP = resolveYtdlp();   // whenReady'de ensureYtdlpWritable ile yazılabilir kopyaya taşınır
const FFMPEG = resolveFfmpeg();
const TRACKER = resolveTracker();
const CAPTION_TOOL = app.isPackaged && TRACKER.prefix.length === 0 ? TRACKER.cmd : null;

// Dondurulmuş takip ikilisi hiç açılamadığında (PyInstaller bootloader hatası)
// ham "Failed to load Python DLL / LoadLibrary" çıktısı kullanıcıya hiçbir şey
// anlatmıyor — bu bir paketleme sorunudur, videoyla ilgisi yoktur. (v1.15.0'da
// spec'teki strip=True Windows bootloader'ını bozmuştu; bkz. tracker.spec.)
function trackerErrorMessage(stderr) {
  const raw = stderr || '';
  if (/Failed to load Python DLL|PYI-\d+:ERROR|LoadLibrary/i.test(raw)) {
    return 'Kişi takibi bileşeni bu bilgisayarda başlatılamadı (takip motoru açılmıyor).\n'
      + 'Uygulamayı en son sürüme güncelleyin; sorun sürerse kişi takibini kapatıp diğer özellikleri kullanabilirsiniz.';
  }
  return 'Kişi takibi başarısız:\n' + raw.split(/\r?\n/).filter(Boolean).slice(-3).join('\n');
}

// --- GPU hızlandırmalı kodlama ---
// Gömülü ffmpeg-static ikilisi NVENC/QuickSync/AMF (Win/Linux) ve VideoToolbox
// (macOS) ile derlenmiş, ancak gerçek kullanılabilirlik kullanıcının donanım/
// sürücüsüne bağlı — bu yüzden varsayımla değil, küçük bir test kodlamasıyla
// çalışma zamanında tespit edilir. Bulunamazsa veya render sırasında hata
// verirse CPU'ya (libx264) sessizce düşülür.
const ENCODER_CANDIDATES = {
  win32: ['h264_nvenc', 'h264_qsv', 'h264_amf'],
  linux: ['h264_nvenc', 'h264_qsv', 'h264_amf'],
  darwin: ['h264_videotoolbox']
};

function probeEncoder(codec) {
  return new Promise((resolve) => {
    const args = ['-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=0.5', '-frames:v', '5', '-c:v', codec, '-f', 'null', '-'];
    const proc = spawn(FFMPEG, args, { windowsHide: true, env: procEnv });
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    const timer = setTimeout(() => { try { proc.kill(); } catch {} finish(false); }, 8000);
    proc.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
    proc.on('error', () => { clearTimeout(timer); finish(false); });
  });
}

let encoderPromise = null;
function getEncoder() {
  if (!encoderPromise) {
    encoderPromise = (async () => {
      for (const codec of ENCODER_CANDIDATES[process.platform] || []) {
        if (await probeEncoder(codec)) return codec;
      }
      return 'libx264';
    })();
  }
  return encoderPromise;
}

// Donanım kodlayıcıyla eşleşen donanım çözücü (decode) bayrağı. Ölçüldü:
// GPU'da yalnızca kodlama %10-15 kazandırıyor; asıl kazanç (2-2.5x) 4K/AV1
// gibi ağır kaynakların çözme adımı da GPU'ya taşındığında ortaya çıkıyor.
// Gerçek dosyada çözme başarısız olursa runEncodeWithFallback zaten CPU'ya
// düşer, bu yüzden ayrı bir çözme probu gerekmiyor.
const HWACCEL_FOR_ENCODER = {
  h264_nvenc: ['-hwaccel', 'cuda'],
  h264_qsv: ['-hwaccel', 'qsv'],
  h264_amf: process.platform === 'win32' ? ['-hwaccel', 'd3d11va'] : [],
  h264_videotoolbox: ['-hwaccel', 'videotoolbox']
};
function hwaccelArgs(codec) {
  return HWACCEL_FOR_ENCODER[codec] || [];
}

// crf: 0-51 arası kalite hedefi (libx264 ölçeği); diğer kodlayıcılar için
// en yakın karşılığa çevrilir.
function videoEncodeArgs(codec, crf) {
  switch (codec) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', String(crf), '-b:v', '0'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', String(crf)];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf + 2)];
    case 'h264_videotoolbox':
      // -q:v 1-100 (yüksek=iyi kalite), crf'in tersi yönde; kabaca karşılık
      return ['-c:v', 'h264_videotoolbox', '-q:v', String(Math.max(1, 100 - crf * 3))];
    default:
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf)];
  }
}

// buildArgs(hwaccel, videoArgs) → tam ffmpeg argüman listesi (hwaccel bayrağı
// -i'den önceki uygun konuma, videoArgs -c:v olarak yerleştirilir). Donanım
// çözme/kodlama gerçek render sırasında (probe'u geçmesine rağmen) hata
// verirse tek seferlik tam CPU'ya düşüşle otomatik tekrar dener.
async function runEncodeWithFallback(buildArgs, crf, onLine, cwd) {
  const encoder = await getEncoder();
  const r1 = await runProc(FFMPEG, buildArgs(hwaccelArgs(encoder), videoEncodeArgs(encoder, crf)), onLine, cwd);
  if (r1.code === 0 || encoder === 'libx264' || cancelRequested) return r1;
  win.webContents.send('log', `GPU kodlama (${encoder}) başarısız oldu, CPU ile devam ediliyor…`);
  return runProc(FFMPEG, buildArgs([], videoEncodeArgs('libx264', crf)), onLine, cwd);
}

// --- v1.18.0: trimtube:// derin bağlantı (tarayıcı eklentisi kulvarı) ---
// GÜVENLİK: gelen bağlantı GÜVENİLMEYEN girdidir — herhangi bir web sayfası
// trimtube://… açtırabilir. Bu yüzden yalnızca katı biçimde doğrulanmış YouTube
// video kimliği / host'u kabul edilir; doğrulanmayan hiçbir şey indirme
// katmanına (yt-dlp) ulaşamaz.
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com']);

function parseDeepLink(raw) {
  try {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const u = new URL(raw.trim());
    if (u.protocol !== 'trimtube:') return null;

    // Başlangıç saniyesi: yalnız sayı, 0..24 saat arası kelepçelenir
    let startSec = 0;
    const rawT = u.searchParams.get('t');
    if (rawT !== null) {
      const t = Number(rawT);
      if (Number.isFinite(t)) startSec = Math.max(0, Math.min(86400, Math.floor(t)));
    }

    // 1) Tercih edilen biçim: ?v=<11 karakterlik video kimliği>
    const v = u.searchParams.get('v');
    if (v && YT_ID_RE.test(v)) {
      return { url: `https://www.youtube.com/watch?v=${v}`, startSec };
    }

    // 2) Alternatif: ?url=<tam YouTube adresi> — host allowlist'i ZORUNLU
    const rawUrl = u.searchParams.get('url');
    if (rawUrl) {
      const target = new URL(rawUrl);
      if ((target.protocol === 'https:' || target.protocol === 'http:') && YT_HOSTS.has(target.hostname)) {
        return { url: target.href, startSec };
      }
    }
    return null;
  } catch {
    return null; // bozuk/ayrıştırılamayan bağlantı sessizce yok sayılır
  }
}

// Pencere henüz hazır değilken gelen bağlantı (soğuk başlatma) kaybolmasın diye
// kuyruklanır; renderer yüklenince gönderilir.
let pendingDeepLink = null;

function deliverDeepLink(link) {
  if (!link) return;
  console.log('[deep-link]', link.url, 'start=' + link.startSec);
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isLoading()) {
    win.webContents.send('deep-link', link);
  } else {
    pendingDeepLink = link;
  }
}

// argv içinden trimtube:// bağlantısını ayıklar (Windows/Linux yolu)
function deepLinkFromArgv(argv) {
  const hit = (argv || []).find(a => typeof a === 'string' && a.startsWith('trimtube://'));
  return hit ? parseDeepLink(hit) : null;
}

function focusMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 640,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    title: 'TrimTube',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });

  // Soğuk başlatmada gelen derin bağlantı, renderer hazır olunca teslim edilir
  win.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      const link = pendingDeepLink;
      pendingDeepLink = null;
      win.webContents.send('deep-link', link);
    }
  });

  // F12: sorun bildirimlerinde konsol hatasını görebilmek için DevTools
  win.webContents.on('before-input-event', (e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') win.webContents.toggleDevTools();
  });
}

// GitHub Releases'teki en son (Draft/Prerelease olmayan) sürümü kontrol eder.
// İşletim sisteminin kendi (opak) bildirim/otomatik-kurulum akışı yerine
// tamamen uygulama içi kart üzerinden, kullanıcının açıkça "Güncelle" ve
// "Yeniden başlat" butonlarına basmasıyla ilerleyen bir akış kullanılır —
// hem şeffaf hem de sessiz kurulum hatalarının fark edilmesini sağlar.
// macOS'ta uygulama kod imzasız olduğu için indirme/kurulum başarısız
// olabilir; bu durumda hata kart üzerinde gösterilir. Linux (.deb) hedefi
// electron-updater tarafından desteklenmediği için atlanır.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

function initAutoUpdate() {
  if (!app.isPackaged) return;
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;

  autoUpdater.on('update-available', (info) => {
    win.webContents.send('update-available', info.version);
  });
  autoUpdater.on('download-progress', (p) => {
    win.webContents.send('update-progress', Math.round(p.percent));
  });
  autoUpdater.on('update-downloaded', () => {
    win.webContents.send('update-ready');
  });
  autoUpdater.on('error', (err) => {
    console.error('[autoUpdater]', err.message);
    win.webContents.send('update-error', err.message);
  });

  autoUpdater.checkForUpdates().catch((err) => console.error('[autoUpdater]', err.message));
}

// macOS'ta imzasız uygulamada oto-kurulum imza doğrulamasına takılır; kullanıcı
// bunun yerine en son release'i tarayıcıda açıp dmg'yi elle indirir.
ipcMain.handle('open-release-page', () => shell.openExternal('https://github.com/mehmetakarim/TrimTube/releases/latest'));

ipcMain.handle('update-download', () => autoUpdater.downloadUpdate());
// isSilent=false: kurulum sihirbazı görünür açılır (sessiz kurulumda oluşabilecek
// hataların kullanıcı tarafından fark edilmeden uygulamanın silinmesini önler).
// isForceRunAfter=true: kurulum bitince uygulama otomatik yeniden başlar.
ipcMain.handle('update-install', () => autoUpdater.quitAndInstall(false, true));

// --- Tek örnek kilidi (v1.18.0) ---
// Derin bağlantı için ŞART: ikinci kez açılış yeni pencere yerine mevcut
// pencereyi öne getirip bağlantıyı ona teslim eder. Yan fayda: uygulama artık
// yanlışlıkla iki kez açılmaz.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    focusMainWindow();
    deliverDeepLink(deepLinkFromArgv(argv)); // Windows/Linux: bağlantı argv'de gelir
  });

  // macOS: bağlantı argv yerine bu olayla gelir (uygulama kapalıyken de tetiklenir)
  app.on('open-url', (event, url) => {
    event.preventDefault();
    focusMainWindow();
    deliverDeepLink(parseDeepLink(url));
  });

  app.whenReady().then(() => {
    // Protokol kaydı. Dev modunda (paketlenmemiş) execPath Electron ikilisidir;
    // Windows'ta kaydın çalışması için betik yolu argüman olarak verilmeli.
    if (app.isPackaged) {
      app.setAsDefaultProtocolClient('trimtube');
    } else if (process.platform === 'win32' && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('trimtube', process.execPath, [path.resolve(process.argv[1])]);
    }

    // Soğuk başlatmada bağlantı argv ile gelmiş olabilir (Windows/Linux)
    const initial = deepLinkFromArgv(process.argv);
    if (initial) pendingDeepLink = initial;

    ensureYtdlpWritable();  // yt-dlp'yi yazılabilir userData kopyasına taşı (yalnız dosya işlemi — hızlı)
    createWindow();
    initAutoUpdate();
    getEncoder().then((e) => console.log('[encoder]', e)); // ilk render'dan önce arka planda tespit edilsin
    // Sürüm karşılaştırmaları pahalı (ikili macOS'ta 20-30 sn'de açılabiliyor) →
    // pencere açıldıktan SONRA, arka planda; açılışı bloklamazlar (v1.18.1).
    adoptNewerBundledYtdlp().catch(() => {});
    maybeAutoUpdateYtdlp();  // günde bir, sessiz, arka planda (indirmeyi engellemez)
  });
}
app.on('window-all-closed', () => app.quit());

// --- v1.17.0: yt-dlp kendini güncelleme ---
// yt-dlp YouTube iç yapısı değiştikçe eskirse indirme kırılır; userData'daki
// yazılabilir kopya --update-to ile kendini yerinde günceller. Kendi süreç
// takibini kullanır (paylaşılan currentProc'a DOKUNMAZ — indirme "İptal"i
// güncellemeyi, güncelleme de indirmeyi öldürmesin).
let ytdlpUpdating = false;
const YTDLP_UPDATE_INTERVAL = 24 * 60 * 60 * 1000; // günde bir
// Güncelleme zaman aşımı (v1.18.1): eski 60 sn YETERSİZDİ. Bütçe = ikilinin
// açılması (macOS 26'da 20-30 sn) + ~37 MB indirme (yavaş bağlantıda dakikalar)
// + yerine yazma. Kısa sınır güncellemeyi tam ortasında öldürüyordu; sahada
// yt-dlp aylarca eski kalıp indirmeler HTTP 403 veriyordu.
const YTDLP_UPDATE_TIMEOUT = 10 * 60 * 1000;

// --update-to stable@latest → kendini son kararlı sürüme çeker. --ignore-config
// ZORUNLU: kullanıcının global yt-dlp config'i eski ikiliye tanımadığı bayrak
// enjekte edip çökertebiliyor (self-update testinde kanıtlandı).
function runYtdlpUpdate() {
  return new Promise((resolve) => {
    if (ytdlpUpdating) return resolve({ error: 'Güncelleme zaten sürüyor.' });
    if (!app.isPackaged) {
      return ytdlpVersion(YTDLP).then(v => resolve({ ok: true, updated: false, version: v, dev: true }));
    }
    ytdlpUpdating = true;
    const proc = spawn(YTDLP, ['--ignore-config', '--update-to', 'stable@latest'],
      { windowsHide: true, env: procEnv });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, YTDLP_UPDATE_TIMEOUT);
    proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { out += d.toString('utf8'); });
    proc.on('close', async (code) => {
      clearTimeout(timer);
      ytdlpUpdating = false;
      const mUpd = out.match(/Updated yt-dlp to stable@(\d{4}\.\d{2}\.\d{2}[^\s]*)/);
      const mCur = out.match(/is up to date \(stable@(\d{4}\.\d{2}\.\d{2}[^\s)]*)/);
      if (code === 0) {
        // Sürüm önce çıktıdan okunur; yoksa ikiliye sorulur (asenkron)
        const version = (mUpd && mUpd[1]) || (mCur && mCur[1]) || await ytdlpVersion(YTDLP);
        if (version) saveSettings({ ytdlpVersion: version });
        resolve({ ok: true, updated: !!mUpd, version });
      } else if (timedOut) {
        resolve({ error: 'Güncelleme zaman aşımına uğradı — bağlantınız yavaş olabilir, sonra tekrar deneyin.' });
      } else {
        resolve({ error: out.split(/\r?\n/).filter(Boolean).slice(-2).join('\n') || 'Güncelleme başarısız.' });
      }
    });
    proc.on('error', (err) => { clearTimeout(timer); ytdlpUpdating = false; resolve({ error: err.message }); });
  });
}

// Sessiz otomatik güncelleme (v1.18.1'de sağlamlaştırıldı): pencere yüklendikten
// sonra gecikmeli çalışır (ilk indirmeyi engellemez), bildirim göstermez.
// - Hiç kontrol edilmediyse (ilk açılış) daha erken tetiklenir: yt-dlp'nin
//   güncel olması indirmenin çalışması için kritik.
// - Başarısızlıkta ytdlpLastCheck YAZILMAZ → sonraki açılışta yeniden denenir
//   (24 saat beklenmez); ağ yoksa sessizce mevcut kopyayla devam edilir.
function maybeAutoUpdateYtdlp() {
  if (!app.isPackaged) return;
  const last = loadSettings().ytdlpLastCheck || 0;
  if (Date.now() - last < YTDLP_UPDATE_INTERVAL) return;
  const delay = last === 0 ? 4000 : 12000;  // ilk açılışta erken başla
  setTimeout(async () => {
    const r = await runYtdlpUpdate();
    if (r.ok) saveSettings({ ytdlpLastCheck: Date.now() });
    else console.error('[ytdlp] otomatik güncelleme başarısız (sonraki açılışta yeniden denenecek):', r.error);
  }, delay);
}

// Ayarlar ekranı gösterimi: bilinen sürüm + son kontrol zamanı.
// v1.18.1: sürüm okuma asenkron — Ayarlar ekranı artık donmuyor.
ipcMain.handle('ytdlp-info', async () => {
  const s = loadSettings();
  let version = s.ytdlpVersion;
  if (!version) {
    version = await ytdlpVersion(YTDLP);
    if (version) saveSettings({ ytdlpVersion: version });
  }
  return { version: version || null, lastCheck: s.ytdlpLastCheck || 0 };
});

// Elle "Şimdi güncelle": kullanıcı tetikler, sonuç renderer'da toast/mesaj olur
ipcMain.handle('ytdlp-update', async () => {
  const r = await runYtdlpUpdate();
  if (r.ok) saveSettings({ ytdlpLastCheck: Date.now() });
  return r;
});

// yt-dlp'nin stderr çıktısından kullanıcıya gösterilebilir hata mesajı ayıklar
// yt-dlp'nin ham İngilizce hatalarını bilinen kalıplara göre anlaşılır Türkçe
// karşılıklara çevirir. Eşleşme yoksa ham ERROR satırı gösterilir (teşhis için).
const ERROR_PATTERNS = [
  [/Sign in to confirm your age|age-restricted|inappropriate for some users/i,
    'Bu video yaş kısıtlamalı. YouTube oturum açmadan indirilemiyor.'],
  [/Private video|This video is private/i,
    'Bu video gizli (private) olarak işaretlenmiş, indirilemiyor.'],
  [/members-only|join this channel/i,
    'Bu video yalnızca kanal üyelerine açık, indirilemiyor.'],
  [/video is unavailable|video has been removed|no longer available|account.*terminated/i,
    'Bu video kaldırılmış veya artık kullanılamıyor.'],
  [/not available in your country|geo|blocked it in your country/i,
    'Bu video bulunduğunuz bölgede erişime kapalı.'],
  [/This live event will begin|Premieres in|is not currently live/i,
    'Bu bir canlı yayın/prömiyer; henüz yayınlanmadığı için indirilemiyor.'],
  [/Sign in to confirm.*not a bot|confirm you.?re not a robot/i,
    'YouTube bot doğrulaması istiyor. Bir süre sonra tekrar deneyin.'],
  [/Unable to download webpage|Failed to resolve|getaddrinfo|Temporary failure in name resolution|Connection.*timed out|Network is unreachable/i,
    'İnternet bağlantısı kurulamadı. Bağlantınızı kontrol edip tekrar deneyin.'],
  [/Unsupported URL|is not a valid URL|Unable to extract/i,
    'Bağlantı tanınamadı. Geçerli bir YouTube video bağlantısı olduğundan emin olun.'],
  [/HTTP Error 429|Too Many Requests/i,
    'YouTube çok fazla istek nedeniyle geçici olarak engelledi. Birkaç dakika sonra deneyin.']
];

function extractError(stderr) {
  const raw = stderr || '';
  for (const [re, msg] of ERROR_PATTERNS) {
    if (re.test(raw)) return msg;
  }
  const lines = raw.split(/\r?\n/).filter(l => l.includes('ERROR'));
  return lines.length ? lines.join('\n') : (raw || 'Bilinmeyen hata');
}

function toSec(hms) {
  return hms.split(':').reverse().reduce((acc, p, i) => acc + Number(p) * Math.pow(60, i), 0);
}

// Bir alt süreci çalıştırır, stdout satırlarını onLine'a iletir.
// UTF-8 karakterlerin chunk sınırında bölünmemesi için StringDecoder kullanır.
function runProc(cmd, args, onLine, cwd, env = procEnv) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env, cwd });
    currentProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { currentProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { currentProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

// --- İnce ayar şeridi için dalga formu üretimi ---
// Önizleme akışının (360p progressive mp4) yalnızca istenen aralığını HTTP range
// ile okuyup showwavespic ile PNG üretir. İndirme/kesme işlerinden bağımsızdır:
// currentProc'a dokunmaz (İptal butonu dalga formunu öldürmesin), kendi içinde
// önceki isteği iptal eder (kullanıcı slider'ı hızlı oynattığında birikme olmasın).
let waveformProc = null;

// Video zaten önbelleğe indirilmişse dalga formunu uzak YouTube akışı yerine
// yerel dosyadan üret: <1 sn sürer, ağ hızından/YouTube kısıtlamasından
// bağımsızdır. Kalite ne seçilmiş olursa olsun ses içeriği aynıdır, bu yüzden
// bu id ile başlayan herhangi bir önbellek dosyası iş görür.
function findCachedMedia(videoId) {
  if (!videoId) return null;
  try {
    const cacheDir = path.join(app.getPath('userData'), 'cache');
    const hit = fs.readdirSync(cacheDir).find(f =>
      f.startsWith(`${videoId}_`) && (f.endsWith('.mp4') || f.endsWith('.mp3'))
    );
    return hit ? path.join(cacheDir, hit) : null;
  } catch {
    return null;
  }
}

ipcMain.handle('waveform', async (e, { url, start, duration, videoId, localPath }) => {
  // Yerel dosya modu: dalga formu doğrudan kaynak dosyadan (en hızlı yol);
  // YouTube modu: önce önbellek, yoksa uzak önizleme akışı
  const localFile = (localPath && fs.existsSync(localPath)) ? localPath : findCachedMedia(videoId);
  const input = localFile || previewInput(url, videoId);
  if (!input) return null;
  // Yeni bir istek eskisinin yerini alıyor — bu normal/beklenen bir iptal,
  // hata değil. supersededByNewer bayrağı aşağıda "hata" olarak loglanmasını
  // engeller (aksi halde her slider hareketinde konsola sahte hata düşerdi).
  if (waveformProc) { waveformProc.supersededByNewer = true; try { waveformProc.kill(); } catch {} waveformProc = null; }

  const out = path.join(os.tmpdir(), `trimtube-wave-${Date.now()}.png`);
  const args = [
    '-y', '-ss', String(start), '-i', input, '-t', String(duration),
    // scale=sqrt: kısık sesli konuşmayı görünür kılar, gerçek sessizlik düz kalır —
    // kesim noktasını diyalog/sessizlik sınırına koymayı kolaylaştırır
    '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=900x92:colors=0A84FF:scale=sqrt',
    '-frames:v', '1', out, '-loglevel', 'error'
  ];

  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true, env: procEnv });
    waveformProc = proc;
    let errBuf = '';
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    // Yerel dosyadan üretim saniyeler sürer; uzak akışta YouTube'un hız
    // kısıtlaması devreye girebildiği için daha geniş pay bırakılır.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, localFile ? 15000 : 45000);
    const report = (msg) => {
      console.error(msg);
      try { win && !win.isDestroyed() && win.webContents.send('main-error', msg); } catch {}
    };
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (waveformProc === proc) waveformProc = null;
      if (proc.supersededByNewer) return resolve(null); // beklenen iptal, sessizce geç
      if (timedOut) report('[waveform] zaman aşımına uğradı (30s) — muhtemelen eşzamanlı ağır bir işlem CPU\'yu meşgul ediyor');
      if (code !== 0 || !fs.existsSync(out)) {
        if (!timedOut) report(`[waveform] başarısız, code: ${code} ${errBuf.trim()}`);
        return resolve(null);
      }
      try {
        const b64 = fs.readFileSync(out).toString('base64');
        fs.rmSync(out, { force: true });
        resolve('data:image/png;base64,' + b64);
      } catch (err) {
        report('[waveform] dosya okunamadı: ' + err.message);
        resolve(null);
      }
    });
    proc.on('error', (err) => { clearTimeout(timer); report('[waveform] spawn hatası: ' + err.message); resolve(null); });
  });
});

// --- Faz 12: kare önizlemeli film şeridi (ana zaman çizelgesi arka planı) ---
// 12 kare, videoya eşit aralıklı. Her kare için ayrı `-ss T -i input` girdisi
// kullanılır (hızlı sarma): tüm videoyu çözmeden — uzak akışta da — saniyeler
// içinde biter. Kendi süreç takibi vardır; yeni istek eskisini iptal eder
// (waveform ile aynı kalıp), indirme/kesme işlerine dokunmaz.
let filmstripProc = null;

ipcMain.handle('filmstrip', async (e, { url, duration, videoId, localPath }) => {
  const localFile = (localPath && fs.existsSync(localPath)) ? localPath : findCachedMedia(videoId);
  const input = localFile || previewInput(url, videoId);
  if (!input || !duration || duration <= 0) return null;
  if (filmstripProc) { filmstripProc.supersededByNewer = true; try { filmstripProc.kill(); } catch {} filmstripProc = null; }

  const FRAMES = 12;
  const out = path.join(os.tmpdir(), `trimtube-strip-${Date.now()}.png`);
  const inputs = [];
  const labels = [];
  for (let i = 0; i < FRAMES; i++) {
    // Kareler aralık ortalarından: (i+0.5)/FRAMES — kapak/kapanış karesine denk gelmesin
    const t = Math.min(Math.max(0, duration - 0.5), ((i + 0.5) / FRAMES) * duration);
    inputs.push('-ss', t.toFixed(2), '-i', input);
    labels.push(`[v${i}]`);
  }
  const chains = Array.from({ length: FRAMES }, (_, i) => `[${i}:v]scale=160:-2[v${i}]`).join(';');
  const args = [
    '-y', ...inputs,
    '-filter_complex', `${chains};${labels.join('')}hstack=inputs=${FRAMES}`,
    '-frames:v', '1', out, '-loglevel', 'error'
  ];

  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true, env: procEnv });
    filmstripProc = proc;
    let errBuf = '';
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, localFile ? 20000 : 60000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (filmstripProc === proc) filmstripProc = null;
      if (proc.supersededByNewer) return resolve(null); // beklenen iptal
      if (timedOut || code !== 0 || !fs.existsSync(out)) {
        // Film şeridi süs katmanıdır: başarısızlık sessizce yutulur, akış etkilenmez
        if (!timedOut && code !== 0) console.error('[filmstrip] başarısız:', errBuf.trim().split('\n').pop() || code);
        return resolve(null);
      }
      try {
        const b64 = fs.readFileSync(out).toString('base64');
        fs.rmSync(out, { force: true });
        resolve('data:image/png;base64,' + b64);
      } catch {
        resolve(null);
      }
    });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
  });
});

const captionSceneCache = new Map();
ipcMain.handle('caption-style-preview', async (_event, request) => {
  const {id, appearance, words, duration, source, start=0, layout} = request || {};
  if (!CaptionStyles.get(id) || !Array.isArray(words) || !words.length || words.length > 20000 ||
      !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(start) || start<0) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'trimtube-subtle-preview-'));
  try {
    const run = (cmd,args,onLine=()=>{}) => new Promise(resolve => {
      execFile(cmd,args,{env:procEnv,windowsHide:true,timeout:25000,maxBuffer:4*1024*1024},
        (err,stdout,stderr)=>{String(stdout||'').split(/\r?\n/).forEach(onLine);resolve({code:err ? -1 : 0,stderr});});
    });
    const input = source?.localPath && fs.existsSync(source.localPath) ? source.localPath : previewInput(source?.url,source?.videoId);
    let cuts=[];
    if (input) {
      const fileStat=fs.existsSync(input)?fs.statSync(input):null;
      const key=JSON.stringify([input,fileStat?.mtimeMs,start,duration]);
      if(!captionSceneCache.has(key)) {
        if(captionSceneCache.size>=12)captionSceneCache.delete(captionSceneCache.keys().next().value);
        const pending=SubtleOverlay.sceneCuts({ffmpeg:FFMPEG,run,source:input,start,duration,cancelled:()=>false});
        captionSceneCache.set(key,pending);
        pending.catch(()=>captionSceneCache.delete(key));
      }
      cuts=await captionSceneCache.get(key);
    }
    return await SubtleOverlay.prepare({dir,id,appearance,layout,words,total:duration,dims:{w:360,h:640},cuts,
      python:resolvePython(),captionTool:CAPTION_TOOL,run,cancelled:()=>false});
  } catch { return null; }
  finally { try {fs.rmSync(dir,{recursive:true,force:true});} catch {} }
});

ipcMain.handle('caption-first-frame', (e, { url, videoId, localPath }) => {
  const input = (localPath && fs.existsSync(localPath)) ? localPath : previewInput(url, videoId);
  if (!input) return null;
  return new Promise(resolve => {
    execFile(FFMPEG, ['-v','error','-i',input,'-frames:v','1','-vf','scale=480:-2','-c:v','mjpeg','-f','image2pipe','pipe:1'],
      { encoding:'buffer', timeout:12000, maxBuffer:2*1024*1024, windowsHide:true, env:procEnv },
      (error, bytes) => resolve(error || !bytes.length ? null : 'data:image/jpeg;base64,' + bytes.toString('base64')));
  });
});

ipcMain.handle('get-default-folder', () => app.getPath('downloads'));

ipcMain.handle('choose-folder', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle('open-folder', (e, folder) => shell.openPath(folder));

ipcMain.handle('choose-image', async () => {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Görsel', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
  });
  return res.canceled ? null : res.filePaths[0];
});

function youtubePreviewDirectory() { return path.join(cacheDirPath(), 'youtube-previews-v1'); }
function previewInput(url, videoId) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return url;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return null;
  try {
    const expected = path.join(youtubePreviewDirectory(), `${videoId}.mp4`);
    return fileURLToPath(url) === expected && fs.existsSync(expected) ? expected : null;
  } catch { return null; }
}
const youtubePreview = require('./youtube-preview').createPreview({
  directory: youtubePreviewDirectory, executable: () => YTDLP, ffmpeg: FFMPEG, env: procEnv
});
ipcMain.handle('youtube-preview', (e, request) => youtubePreview.prepare(request));
ipcMain.handle('youtube-preview-cancel', () => youtubePreview.cancel());
app.on('before-quit', () => youtubePreview.cancel());
ipcMain.handle('get-info', (e, url) => {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      ['--ignore-config', '--js-runtimes', 'node', '--socket-timeout', '20', '--retries', '1', '-j', '--no-playlist', '--no-warnings', '--', url],
      { maxBuffer: 100 * 1024 * 1024, env: procEnv, windowsHide: true, timeout: 120000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(err.killed ? 'Video bilgisi 120 saniyede alınamadı. Bağlantıyı kontrol edip yeniden deneyin.' : extractError(stderr || err.message)));
        try {
          const j = JSON.parse(stdout);
          // Önizleme için ses+görüntü içeren (progressive) bir mp4 akışı seç;
          // düşük çözünürlük yeterli, amaç kesim noktası seçimi
          const prog = (j.formats || []).filter(f =>
            f.url && f.vcodec !== 'none' && f.acodec !== 'none' &&
            (f.protocol || '').startsWith('http') && f.ext === 'mp4'
          );
          prog.sort((a, b) => (a.height || 0) - (b.height || 0));
          const preferred = prog.filter(f => (f.height || 0) <= 480).pop() || prog[0];
          resolve({
            id: j.id,
            youtube: j.extractor_key === 'Youtube',
            title: j.title,
            duration: j.duration,
            thumbnail: j.thumbnail,
            uploader: j.uploader || j.channel || '',
            previewUrl: preferred ? preferred.url : null,
            // Altyazı: manuel diller olduğu gibi; otomatik (ASR) listesi yüzlerce
            // çeviri varyantı içerdiğinden yalnızca Türkçe varyantlar aktarılır
            subLangs: Object.keys(j.subtitles || {}),
            autoLangs: Object.keys(j.automatic_captions || {}).filter(l => l === 'tr' || l.startsWith('tr-')),
            // Video sahibinin tanımladığı bölümler — hazır kesim önerisi olarak sunulur
            chapters: (j.chapters || []).map(c => ({
              title: c.title,
              start: Math.floor(c.start_time || 0),
              end: Math.floor(c.end_time || 0)
            }))
          });
        } catch {
          reject(new Error('Video bilgisi çözümlenemedi.'));
        }
      }
    );
  });
});

function sanitizeName(name) {
  return name.replace(/[\\/:*?"<>|]/g, '').trim() || 'video';
}

// --- Faz 9: oynatma listesi (playlist) toplu indirme ---
// --flat-playlist ile videoları indirmeden yalnızca listeyi (id/başlık/süre)
// alır; kullanıcı seçtiklerini kuyruğa ekler.
ipcMain.handle('get-playlist', (e, url) => {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      ['--flat-playlist', '-J', '--no-warnings', url],
      { maxBuffer: 200 * 1024 * 1024, env: procEnv },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(extractError(stderr)));
        try {
          const j = JSON.parse(stdout);
          const entries = (j.entries || [])
            .filter(en => en && en.id && en.ie_key !== 'YoutubeTab') // alt-liste değil, video
            .map(en => ({
              id: en.id,
              title: en.title || en.id,
              url: en.url || `https://www.youtube.com/watch?v=${en.id}`,
              duration: Math.floor(en.duration || 0)
            }));
          resolve({ title: j.title || 'Oynatma listesi', count: entries.length, entries });
        } catch {
          reject(new Error('Oynatma listesi çözümlenemedi.'));
        }
      }
    );
  });
});

// --- Faz 8: yerel dosya kaynağı ---
// Sürükle-bırak (veya dosya seçici) ile alınan yerel video, YouTube akışıyla
// aynı boru hattından geçer: önizleme file:// ile oynatılır; kesme, format,
// kişi takibi, Whisper altyazısı ve marka aynen çalışır — yalnızca indirme
// adımı atlanır (dosya doğrudan işlenir, önbelleğe kopyalanmaz).
const LOCAL_VIDEO_EXTS = ['mp4', 'mkv', 'mov', 'webm', 'm4v', 'avi'];

// ffmpeg -i stderr'inden süre + boyut okur (ffprobe pakete dahil değil)
function probeMedia(file) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', file], { windowsHide: true, env: procEnv });
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d.toString('utf8'); });
    proc.on('close', () => {
      const dm = buf.match(/Duration:\s*(\d+):(\d+):(\d+)/);
      const vm = buf.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
      resolve({
        duration: dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]) : 0,
        w: vm ? +vm[1] : 0,
        h: vm ? +vm[2] : 0
      });
    });
    proc.on('error', () => resolve({ duration: 0, w: 0, h: 0 }));
  });
}

ipcMain.handle('local-info', async (e, filePath) => {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { error: 'Bu bir dosya değil.' };
    const ext = path.extname(filePath).toLowerCase().slice(1);
    if (!LOCAL_VIDEO_EXTS.includes(ext)) {
      return { error: `Desteklenmeyen dosya türü (.${ext}). Desteklenenler: ${LOCAL_VIDEO_EXTS.join(', ')}` };
    }
    const meta = await probeMedia(filePath);
    if (!meta.duration || !meta.w) {
      return { error: 'Video okunamadı — dosya bozuk veya desteklenmeyen bir kodekte olabilir.' };
    }
    // Kararlı kısa kimlik (yol+boyut+değişim zamanı): dalga formu ve Whisper
    // SRT önbelleği bu kimlikle çalışır; dosya değişirse kimlik de değişir
    const id = 'local_' + crypto.createHash('md5')
      .update(`${filePath}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 12);
    return {
      id,
      title: path.basename(filePath, path.extname(filePath)),
      duration: meta.duration,
      size: st.size,          // sıkıştırma modalındaki dosya kartı için
      w: meta.w,
      h: meta.h,
      localFile: filePath,
      previewUrl: pathToFileURL(filePath).href
    };
  } catch {
    return { error: 'Dosya okunamadı.' };
  }
});

ipcMain.handle('choose-video', async () => {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Video ve Proje', extensions: [...LOCAL_VIDEO_EXTS, 'trimtube'] },
      { name: 'TrimTube Projesi', extensions: ['trimtube'] }
    ]
  });
  return res.canceled ? null : res.filePaths[0];
});

// --- Faz 12: .trimtube proje dosyası ---
// Proje = oturumun hafif JSON'u (kaynak, kesim, format, takip, altyazı, marka,
// kuyruk). Video verisi içermez. Açılırken "tümü" (kaynak+kesim+kuyruk dahil)
// veya "yalnız ayarlar" (şablon gibi) olarak uygulanabilir.
ipcMain.handle('project-save', async (e, data) => {
  const res = await dialog.showSaveDialog(win, {
    defaultPath: `${sanitizeName(data.title || 'proje')}.trimtube`,
    filters: [{ name: 'TrimTube Projesi', extensions: ['trimtube'] }]
  });
  if (res.canceled || !res.filePath) return { cancelled: true };
  try {
    const doc = { app: 'trimtube', version: 1, savedAt: new Date().toISOString(), ...data };
    fs.writeFileSync(res.filePath, JSON.stringify(doc, null, 2), 'utf8');
    return { ok: true, path: res.filePath };
  } catch (err) {
    return { error: 'Proje kaydedilemedi: ' + err.message };
  }
});

ipcMain.handle('project-draft-read', () => {
  const file = path.join(app.getPath('userData'), 'project-draft.json');
  try { return { ok: true, draft: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (err) { return err.code === 'ENOENT' ? { ok: true, draft: null } : { error: 'Kurtarma taslağı okunamadı.' }; }
});
ipcMain.handle('project-draft-save', (e, project) => {
  try {
    if (!project || (!project.localFile && !project.url)) throw Error('Taslak kaynağı eksik.');
    const content = JSON.stringify({ app: 'trimtube', version: 2, savedAt: new Date().toISOString(), project });
    if (Buffer.byteLength(content) > 5 * 1024 * 1024) throw Error('Taslak 5 MB sınırını aşıyor. Projeyi dosyaya kaydedin.');
    const file = path.join(app.getPath('userData'), 'project-draft.json');
    fs.writeFileSync(file + '.pending', content, 'utf8'); fs.renameSync(file + '.pending', file);
    return { ok: true };
  } catch (err) { return { error: 'Otomatik kayıt yapılamadı: ' + err.message }; }
});

ipcMain.handle('project-open', async (e, filePath) => {
  let p = filePath;
  if (!p) {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'TrimTube Projesi', extensions: ['trimtube'] }]
    });
    if (res.canceled) return { cancelled: true };
    p = res.filePaths[0];
  }
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (data.app !== 'trimtube') return { error: 'Bu bir TrimTube proje dosyası değil.' };
    // Diskte olmayan yollar renderer'da uyarıya dönüşür (sessiz kırılma olmasın)
    if (data.watermark && data.watermark.file && !fs.existsSync(data.watermark.file)) data.watermark.missing = true;
    if (data.localFile && !fs.existsSync(data.localFile)) data.localFileMissing = true;
    return { ok: true, project: data, path: p };
  } catch {
    return { error: 'Proje dosyası okunamadı veya bozuk.' };
  }
});

// Yükleme türü sorusu: yerleşik diyalogla (tasarım diline ek modal gerektirmez)
ipcMain.handle('project-ask-mode', async () => {
  const r = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Tümünü geri yükle', 'Yalnız ayarları uygula', 'Vazgeç'],
    defaultId: 0,
    cancelId: 2,
    title: 'Proje aç',
    message: 'Proje nasıl uygulansın?',
    detail: 'Tümünü geri yükle: video, kesim aralığı ve kuyruk dahil her şey geri gelir.\nYalnız ayarları uygula: kalite/format/takip/altyazı/marka, şablon gibi mevcut oturuma uygulanır.'
  });
  return r.response === 0 ? 'full' : r.response === 1 ? 'settings' : 'cancel';
});

// --- Altyazı gömme ---
// Stiller libass force_style ile uygulanır; üçü de gerçek 1080x1920 çıktı
// üzerinde görsel olarak doğrulandı. FontSize/MarginV değerleri libass'ın
// varsayılan PlayRes (384x288) ölçeğindedir, çıktı boyutuna otomatik ölçeklenir.
const SUBTITLE_STYLES = {
  klasik: 'FontName=Arial,Bold=1,FontSize=13,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=1.5,Shadow=0.5',
  kutulu: 'FontName=Arial,Bold=1,FontSize=13,PrimaryColour=&H00FFFFFF,BorderStyle=4,BackColour=&HA0000000,Outline=0,Shadow=0',
  dolgun: 'FontName=Arial Black,Bold=1,FontSize=17,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2.8,Shadow=0'
};

// SRT'yi kesim penceresine kaydırır: pencere dışındaki bloklar atılır,
// kalanların zamanı klip başlangıcına göre sıfırlanır.
function shiftSrt(content, startSec, durSec) {
  const toMs = (h, m, s, ms) => ((+h * 3600 + +m * 60 + +s) * 1000 + +ms);
  const fmt = (ms) => {
    ms = Math.max(0, Math.round(ms));
    const h = Math.floor(ms / 3600000); ms %= 3600000;
    const m = Math.floor(ms / 60000); ms %= 60000;
    const s = Math.floor(ms / 1000);
    const r = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
  };
  const startMs = startSec * 1000;
  const endMs = (startSec + durSec) * 1000;
  const out = [];
  let idx = 1;
  for (const block of content.split(/\r?\n\r?\n/)) {
    const m = block.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
    if (!m) continue;
    const s = toMs(m[1], m[2], m[3], m[4]);
    const e = toMs(m[5], m[6], m[7], m[8]);
    if (e <= startMs || s >= endMs) continue;
    const lines = block.split(/\r?\n/);
    const text = lines.slice(lines.findIndex(l => l.includes('-->')) + 1).join('\n');
    if (!text.trim()) continue;
    out.push(`${idx++}\n${fmt(Math.max(0, s - startMs))} --> ${fmt(Math.min(endMs, e) - startMs)}\n${text}`);
  }
  return out.length ? out.join('\n\n') + '\n' : '';
}

// Altyazıyı indirip önbelleğe alır (videonun kendisi gibi altyazı da
// tekrar klip kesimlerinde yeniden indirilmesin)
// runner: alt süreci hangi takiple çalıştıracağı (varsayılan ana kuyruk —
// currentProc; AI araçları kendi bağımsız takibini [runAiProc] geçirir ki
// kuyruğun Durdur'u AI'ın altyazı indirmesini öldürmesin, tersi de olmasın).
// Dönüş: { path } | { error } — hata nedeni yutulmaz (saha bulgusu: otomatik
// altyazı uçları geçici 429 verebiliyor; genel "indirilemedi" mesajı yanıltıcıydı).
async function fetchSubtitle(url, videoId, lang, isAuto, runner = runProc) {
  const cacheDir = path.join(app.getPath('userData'), 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, `${videoId}_sub_${lang}${isAuto ? '.auto' : ''}.srt`);
  if (fs.existsSync(cached)) return { path: cached };

  const outBase = path.join(cacheDir, `${videoId}_subdl`);
  const args = [
    '--no-playlist', '--no-warnings', '--skip-download',
    isAuto ? '--write-auto-subs' : '--write-subs',
    '--sub-langs', lang, '--convert-subs', 'srt',
    '--ffmpeg-location', FFMPEG, '-o', outBase, url
  ];
  const r = await runner(YTDLP, args, () => {});

  const produced = `${outBase}.${lang}.srt`;
  if (fs.existsSync(produced)) { fs.renameSync(produced, cached); return { path: cached }; }
  // Dil kodu varyasyonu (ör. tr-TR) — üretilen ilk srt'yi kabul et
  try {
    const alt = fs.readdirSync(cacheDir).find(f => f.startsWith(`${videoId}_subdl`) && f.endsWith('.srt'));
    if (alt) { fs.renameSync(path.join(cacheDir, alt), cached); return { path: cached }; }
  } catch {}
  return { error: r.code !== 0 ? extractError(r.stderr) : 'Altyazı dosyası üretilemedi.' };
}

// --- Faz 7: Whisper ile otomatik altyazı ---
// Videoda gömülü/indirilebilir altyazı yoksa, kesim aralığının sesini
// faster-whisper (subtitle.py) ile metne çevirip SRT üretir. Yalnızca gerekli
// aralığın sesi çıkarıldığı için üretilen SRT doğrudan klip başlangıcına göre
// (0'dan) zamanlanır — shiftSrt gerekmez. Sonuç, id+model+aralık anahtarıyla
// önbelleğe alınır (aynı klip tekrar işlenirse yeniden çözümleme yapılmaz).
// wantWords (Faz 16): animasyonlu altyazı stilleri kelime düzeyi zaman damgası
// ister — subtitle.py'a --words-out da verilir, sonuç SRT'nin yanında ayrıca
// önbellenir. SRT önbelleği varken kelime önbelleği yoksa (klip daha önce
// statik stille işlendi) whisper bir kez yeniden çalışır.
async function transcribeSubtitle(mediaFile, videoId, model, trim, clipSec, tmpDir, wantWords, runner = runProc, cancelled = () => cancelRequested, emit = (channel, value) => win.webContents.send(channel, value)) {
  const cacheDir = path.join(app.getPath('userData'), 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const rangeKey = trim ? `${+toSec(trim.start).toFixed(3)}_${+clipSec.toFixed(3)}` : 'full';
  const cached = path.join(cacheDir, `${videoId}_sub_whisper_${model}_${rangeKey}.srt`);
  const cachedWords = path.join(cacheDir, `${videoId}_sub_whisperwords_${model}_${rangeKey}.json`);
  if (fs.existsSync(cached) && (!wantWords || fs.existsSync(cachedWords))) {
    emit('log', 'Otomatik altyazı önbellekten alındı.');
    return { path: cached, wordsPath: fs.existsSync(cachedWords) ? cachedWords : null };
  }

  // 1) Kesim aralığının sesini 16 kHz mono WAV'a çıkar (whisper'ın beklediği biçim;
  //    ayrıca tüm videoyu değil yalnızca gerekli aralığı çözümleyerek süreyi kısaltır)
  const audioFile = path.join(tmpDir, 'aud.wav');
  const exArgs = ['-y'];
  if (trim) exArgs.push('-ss', trim.start);
  exArgs.push('-i', mediaFile);
  if (trim) exArgs.push('-t', String(clipSec));
  exArgs.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioFile);
  const ex = await runner(FFMPEG, exArgs, () => {});
  if (cancelled()) return { cancelled: true };
  if (ex.code !== 0 || !fs.existsSync(audioFile)) {
    return { error: 'Altyazı için ses çıkarılamadı.' };
  }

  // 2) subtitle.py ile metne çevir. Model ilk kullanımda indirilir; indirme
  //    konumu userData/whisper-models'a sabitlenir (önbellek temizliğinden bağımsız).
  const modelDir = path.join(app.getPath('userData'), 'whisper-models');
  fs.mkdirSync(modelDir, { recursive: true });
  const outSrt = path.join(tmpDir, 'whisper.srt');
  const outWords = path.join(tmpDir, 'whisper_words.json');
  const args = [
    path.join(__dirname, 'subtitle.py'), audioFile,
    '--out', outSrt, '--model', model, '--model-dir', modelDir,
    ...(wantWords ? ['--words-out', outWords] : [])
  ];
  const pythonCmd = resolvePython();
  let errLine = '';
  const tr = await runner(pythonCmd, args, (line) => {
    const m = line.match(/^PROGRESS (\d+)/);
    if (m) { emit('progress', Math.min(99.9, +m[1])); return; }
    if (line.startsWith('STATUS model')) emit('log', 'Altyazı modeli hazırlanıyor (ilk kullanımda indirilir)…');
    else if (line.startsWith('STATUS transcribe')) emit('log', 'Konuşma metne çevriliyor…');
    else if (line.startsWith('ERROR ')) errLine = line.slice(6).trim();
  });
  if (cancelled()) return { cancelled: true };
  if (tr.code !== 0 || !fs.existsSync(outSrt)) {
    let msg = errLine;
    if (!msg) {
      if (/ENOENT/.test(tr.stderr)) msg = 'Python bulunamadı. Otomatik altyazı için Python 3 kurulu olmalı.';
      else msg = tr.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join('\n') || 'Bilinmeyen hata.';
    }
    return { error: 'Otomatik altyazı başarısız: ' + msg };
  }
  try { fs.copyFileSync(outSrt, cached); } catch {}
  if (wantWords && fs.existsSync(outWords)) {
    try { fs.copyFileSync(outWords, cachedWords); } catch {}
  }
  return { path: cached, wordsPath: fs.existsSync(cachedWords) ? cachedWords : null };
}

// yt-dlp indirme argümanları (kalite seçimine göre)
function qualityArgs(quality) {
  if (quality === 'audio') return ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];
  const args = ['-f', 'bv*+ba/b', '--merge-output-format', 'mp4'];
  if (quality === '1080') args.push('-S', 'res:1080,ext:mp4:m4a');
  else if (quality === '720') args.push('-S', 'res:720,ext:mp4:m4a');
  else args.push('-S', 'ext:mp4:m4a');
  return args;
}

function runYtdlp(extraArgs) {
  // Eşzamanlı parça sayısı platforma göre: macOS'ta çoklu bağlantı YouTube tarafından
  // sıfırlanıp "X bytes read, Y more expected" hatası verdiği için 1; Windows'ta bu
  // sorun görülmedi ve -N 8 uzun videolarda ~4-5 kat hız kazandırıyor.
  // --ffmpeg-location: yt-dlp, ses/videoyu birleştirirken sistem PATH'ine bakmak
  // yerine gömülü ffmpeg'i kullanır (ffmpeg kurulu olmayan kullanıcılar için şart).
  const fragments = process.platform === 'win32' ? '8' : '1';
  const args = ['--no-playlist', '--newline', '--progress', '--no-warnings', '-N', fragments, '--ffmpeg-location', FFMPEG, ...extraArgs];
  return runProc(YTDLP, args, (line) => {
    const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    if (m) {
      win.webContents.send('progress', parseFloat(m[1]));
      const eta = line.match(/ETA\s+([\d:]+)/);
      win.webContents.send('eta', eta ? eta[1] : null);
    } else {
      win.webContents.send('log', line.trim());
    }
  });
}

// Önbellekte en yeni 2 video kalsın (tam bölümler büyük yer kaplayabilir)
// Önbellekte en yeni N video (ayarlanabilir, varsayılan 2) kalsın. Altyazı
// (_sub) ve yarım (.part) dosyalar bu sayıma dahil değildir.
function pruneCache(cacheDir, keep) {
  const limit = Math.max(1, loadSettings().cacheLimit || 2);
  try {
    fs.readdirSync(cacheDir)
      .filter(f => f !== keep && !f.endsWith('.part') && !f.includes('_sub') && !f.includes('_ai_'))
      .map(f => ({ f, t: fs.statSync(path.join(cacheDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(limit - 1) // keep dışında (limit-1) video daha kalsın
      .forEach(x => { try { fs.rmSync(path.join(cacheDir, x.f), { force: true }); } catch {} });
  } catch {}
}

// --- Önbellek yönetimi ---
function cacheDirPath() { return path.join(app.getPath('userData'), 'cache'); }

ipcMain.handle('cache-info', () => {
  const dir = cacheDirPath();
  let bytes = 0, videos = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f === 'Cache_Data') continue; // Chromium'un kendi önbelleği, bize ait değil
      const full = path.join(dir, f);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      bytes += st.size;
      if ((f.endsWith('.mp4') || f.endsWith('.mp3')) && !f.endsWith('.part')) videos++;
    }
  } catch {}
  return { bytes, videos };
});

ipcMain.handle('cache-clear', () => {
  const dir = cacheDirPath();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f === 'Cache_Data') continue;
      try { fs.rmSync(path.join(dir, f), { force: true, recursive: true }); } catch {}
    }
  } catch {}
  return { ok: true };
});

// Bir videonun/görselin genişlik-yüksekliğini ffmpeg -i çıktısından okur
// (ffprobe pakete dahil değil). Başarısızlıkta 16:9 varsayılanı döner.
function probeDims(file) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', file], { windowsHide: true, env: procEnv });
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d.toString('utf8'); });
    proc.on('close', () => {
      const m = buf.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
      resolve(m ? { w: +m[1], h: +m[2] } : { w: 1920, h: 1080 });
    });
    proc.on('error', () => resolve({ w: 1920, h: 1080 }));
  });
}

// Watermark overlay konum ifadeleri (W,H=ana; w,h=logo; PAD=kenar payı)
function watermarkOverlayExpr(position, pad) {
  switch (position) {
    case 'sol-ust': return `x=${pad}:y=${pad}`;
    case 'sag-alt': return `x=W-w-${pad}:y=H-h-${pad}`;
    case 'sol-alt': return `x=${pad}:y=H-h-${pad}`;
    case 'sag-ust':
    default: return `x=W-w-${pad}:y=${pad}`;
  }
}

// Başlık için ASS dosyası üretir (üst-orta, kalın, yarı saydam kutu). PlayRes
// çıktı boyutuna eşitlenip yazı/kenar payı oransal ölçeklenir. libass Türkçe
// ve tipografik karakterleri (— « » vb.) doğru işler — drawtext'in aksine.
function writeTitleAss(dir, text, dims, seconds) {
  const fontSize = Math.round(dims.h * 0.05);
  const marginV = Math.round(dims.h * 0.045);
  // ASS metninde satır sonu \N; virgül/süslü parantez sorun çıkarmaz ama
  // kaçış için newline'ları \N'e çeviriyoruz
  const safe = assEscape(text).replace(/\r?\n/g, '\\N');
  const end = `0:00:${String(Math.max(1, Math.min(15, Math.round(seconds)))).padStart(2, '0')}.00`;
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${dims.w}
PlayResY: ${dims.h}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, Bold, BorderStyle, Outline, Shadow, BackColour, Alignment, MarginL, MarginR, MarginV
Style: Baslik, Arial, ${fontSize}, &H00FFFFFF, 1, 4, 0, 0, &H90000000, 8, 60, 60, ${marginV}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,${end},Baslik,,0,0,0,,${safe}
`;
  const p = path.join(dir, 'title.ass');
  fs.writeFileSync(p, ass, 'utf8');
  return 'title.ass'; // cwd=tmpDir ile göreli kullanılacak
}

// --- Faz 16-A: Kelime bazlı animasyonlu altyazı ---
// İki stil: 'vurgulu' (grup ekranda, konuşulan kelime sarıya dönüp büyür) ve
// 'pop' (kelimeler tek tek belirir). Kelime zamanları Whisper'dan (kusursuz)
// veya YouTube SRT bloklarının uzunluk-orantılı bölünmesinden (tahmini) gelir.
const ANIMATED_SUB_STYLES = new Set(['vurgulu', 'pop']);

// Klip-göreli SRT içeriğini kelime çizelgesine çevirir: her bloğun süresi
// kelimelere uzunluk-orantılı paylaştırılır (kelime ağırlığı = harf + sabit —
// kısa kelimeler de asgari süre alır).
function srtToWords(content) {
  const cues = [];
  const seconds = (h, m, s, ms) => +h * 3600 + +m * 60 + +s + +ms / 1000;
  for (const block of content.split(/\r?\n\r?\n/)) {
    const match = block.match(/(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})/);
    if (!match) continue;
    const lines = block.split(/\r?\n/);
    const text = lines.slice(lines.findIndex(line => line.includes('-->')) + 1).join(' ').replace(/<[^>]+>/g, ' ').trim();
    const start = seconds(...match.slice(1, 5)), end = seconds(...match.slice(5, 9));
    if (text && end > start) cues.push({ start, end, text });
  }
  return ReviewData.wordsFromCues(cues);
}

// ASS metin kaçışı: süslü parantez ve ters bölü stil etiketi başlatır
function assEscape(s) {
  return String(s).replace(/\\/g, '').replace(/[{}]/g, '');
}

// Animasyonlu altyazı ASS dosyası üretir; dosya adı cwd=tmpDir ile göreli
// kullanılır. marginV, format tanımlarındaki libass PlayRes(288) ölçeğinden
// gerçek çıktı yüksekliğine ölçeklenir (ASS'ın PlayRes'i = çıktı boyutu).
function writeGalleryAss(dir, words, id, appearance, dims, layout, filename) {
  const style = CaptionStyles.get(id), options = CaptionStyles.settings(id, appearance);
  const bgr = color => color.slice(5,7) + color.slice(3,5) + color.slice(1,3);
  const primary = bgr(style.color || '#ffffff');
  const background = style.fill ? '00' + bgr(style.fill) : '70000000';
  const stamp = t => ReviewData.stamp(t).replace(/,(\d{2})\d$/, '.$1');
  const width = Math.round(dims.w * (layout?.side ?? style.side) / 100);
  const position = layout?.bottom == null ? options.position : 100 - layout.bottom;
  const fontSize = Math.round(dims.h * style.size * options.scale / 100);
  const face = style.typeface || {family:'Arial'};
  const highlight = style.highlightFace;
  const weight = f => f.bold ? 1 : 0;
  const italic = f => f.italic ? 1 : 0;
  const fontTags = f => `\\fn${f.family}\\b${weight(f)}\\i${italic(f)}`;
  const fontDir = path.join(dir,'caption-fonts');
  fs.mkdirSync(fontDir,{recursive:true});
  for (const entry of [face,highlight,style.numberFace]) {
    if (entry?.file) fs.copyFileSync(path.join(__dirname,'renderer','caption-fonts',entry.file),path.join(fontDir,entry.file));
  }
  const border = style.mode === 'box' ? 3 : 1;
  const outline = border === 3 ? Math.max(2, Math.round(fontSize*.13)) : Math.max(1, Math.round(fontSize*.055));
  const events = CaptionStyles.events(ReviewData,words,id).map(event => {
    const scale = Math.round(CaptionStyles.scaleAt(style,0)*100);
    const motion = scale === 100 ? '' : `\\fscx${scale}\\fscy${scale}\\t(0,120,\\fscx100\\fscy100)`;
    const placement = `{\\pos(${Math.round(dims.w/2)},${Math.round(dims.h*position/100)})${motion}}`;
    const text = CaptionStyles.words(id,options,event).map((word,index) => {
      if (id === 'subtle-glide') {
        const offset = Math.max(0,Math.round((event.times[index]-event.start)*1000));
        const size = Math.round(fontSize*(word.scale||1));
        const startSize = word.active ? Math.max(1,Math.round(size*.1)) : size;
        const fade = word.active ? 167 : 67;
        const tint = word.active ? bgr(options.accent) : primary;
        return `{${fontTags(word.face||face)}\\1c&H${tint}&\\fs${startSize}\\1a&HFF&\\t(${offset},${offset+fade},\\1a&H00&\\fs${size})}${assEscape(word.text)}`;
      }
      const selectedFace = word.face || face;
      const size = Math.round(fontSize*(word.scale||1));
      const tint = word.active ? bgr(options.accent) : primary;
      const offset = Math.max(0,Math.round(((event.times?.[index]??event.start)-event.start)*1000));
      const reveal = style.semantic && style.reveal ? `\\1a&HFF&\\t(${offset},${offset+67},\\1a&H00&)` : '';
      return `{${fontTags(selectedFace)}\\1c&H${tint}&\\fs${size}${reveal}}${assEscape(word.text)}`;
    }).join(style.mode === 'stack' ? '\\N' : ' ');
    return `Dialogue: 0,${stamp(event.start)},${stamp(event.end)},Gallery,,0,0,0,,${placement}${text}`;
  });
  fs.writeFileSync(path.join(dir,filename), `[Script Info]
ScriptType: v4.00+
PlayResX: ${dims.w}
PlayResY: ${dims.h}
WrapStyle: 0
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Gallery, ${face.family}, ${fontSize}, &H00${primary}, &H${border === 3 ? background : '28000000'}, &H${background}, ${face.bold ? -1 : 0}, ${border}, ${outline}, ${options.shadow ? Math.max(1, Math.round(fontSize*.08)) : 0}, 5, ${width}, ${width}, 0
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`, 'utf8');
  return filename;
}

function writeKaraokeAss(dir, words, styleName, dims, marginV288, fname, sidePercent = null) {
  const fmtT = (sec) => {
    const cs = Math.max(0, Math.round(sec * 100));
    const h = Math.floor(cs / 360000);
    const m = Math.floor((cs % 360000) / 6000);
    const s = Math.floor((cs % 6000) / 100);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
  };
  const marginV = Math.round((marginV288 / 288) * dims.h);
  const isPop = styleName === 'pop';
  const fontSize = Math.round(dims.h * (isPop ? 0.058 : 0.042));
  const outline = Math.max(2, Math.round(dims.h * 0.004));
  // Renkler ASS BGR: beyaz ana, sarı vurgu
  const HIGHLIGHT = '\\1c&H00E5FF&';

  const events = ReviewData.animationEvents(words, styleName).map(event => {
    // A constant highlighted-word size keeps line wraps stable at transitions.
    const text = isPop
      ? `{\\fscx55\\fscy55\\t(0,90,\\fscx100,\\fscy100)}${assEscape(event.words[0])}`
      : event.words.map((word, index) => index === event.active
        ? `{${HIGHLIGHT}}${assEscape(word)}{\\r}` : assEscape(word)).join(' ');
    return `Dialogue: 0,${fmtT(event.start)},${fmtT(event.end)},Anim,,0,0,0,,${text}`;
  });

  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${dims.w}
PlayResY: ${dims.h}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Anim, Arial Black, ${fontSize}, &H00FFFFFF, &H00000000, &H00000000, 1, 1, ${outline}, 0, 2, ${sidePercent === null ? 60 : Math.round(dims.w * sidePercent / 100)}, ${sidePercent === null ? 60 : Math.round(dims.w * sidePercent / 100)}, ${marginV}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
  const p = path.join(dir, fname);
  fs.writeFileSync(p, ass, 'utf8');
  return fname;
}

// Çıktı formatları: her biri ayrı bir dosya üretir. Kişi takibi yalnızca
// 9:16 çıktısına uygulanır (takip verisi o kırpma genişliği için üretilir);
// 1:1 ve orijinal her zaman merkez kadrajdır.
const FORMAT_DEFS = {
  original: { suffix: '', vf: null, marginV: 25, label: 'orijinal' },
  vertical: {
    suffix: ' [9x16]',
    vf: 'crop=min(iw\\,ih*9/16):ih,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2',
    marginV: 55,
    label: '9:16'
  },
  square: {
    suffix: ' [1x1]',
    vf: 'crop=min(iw\\,ih):min(iw\\,ih),scale=1080:1080:force_original_aspect_ratio=decrease,pad=1080:1080:(ow-iw)/2:(oh-ih)/2',
    marginV: 35,
    label: '1:1'
  },
  // GIF (Faz 12): palet tabanlı tek geçiş; venc/ses yolu ve altyazı/marka/takip
  // zinciri uygulanmaz — amaç "tek tık paylaşımlık kesit". 12 fps + 480px genişlik
  // boyut/kalite dengesinin tatlı noktası.
  gif: { suffix: ' [gif]', vf: null, marginV: 25, label: 'GIF' }
};

const ReviewData = require('./renderer/review-data');
const TimelineData = require('./renderer/timeline-data');
const TimelineRender = require('./timeline-render');
let exportOwner = null;
ipcMain.handle('download', (e, opts) => performExport(e, opts, 'download'));
async function performExport(e, opts, owner) {
  if(exportOwner) return {ok:false,error:'Dışa aktarma veya çıktı provası devam ediyor.'};
  exportOwner=owner;
  let sequenceDir = null;
  try {
    const job = JSON.parse(JSON.stringify(opts));
    const pack = owner === 'download' && job.publishPackage?.enabled;
    if (pack && job.formats?.includes('gif')) throw Error('Yayın paketi için GIF yerine video formatlarını seçin.');
    if (pack) PublishPackage.validate(job.publishPackage, job.sequence ? TimelineData.duration(TimelineData.validate(job.sequence,job.duration)) : job.trim ? toSec(job.trim.end)-toSec(job.trim.start) : job.duration, job.quality === 'audio', job.subtitle);
    const result = await exportMedia(e, job, () => (sequenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trimtube-sequence-'))));
    if (result.ok && pack) {
      win.webContents.send('log', 'Kapak ve yayın dosyaları hazırlanıyor…');
      try {
        const extras = await PublishPackage.create({ options:job.publishPackage, files:result.files, subtitle:job.subtitle, ffmpeg:FFMPEG, run:runProc, cancelled:()=>cancelRequested });
        result.files.push(...extras);
      } catch (err) { return { ok:false, error:err.message + ' Çıktı klasöründeki videoları kullanabilirsiniz.', files:result.files }; }
    }
    return result;
  } catch (err) { return { ok: false, error: err.message }; }
  finally { exportOwner=null; if (sequenceDir) { try { fs.rmSync(sequenceDir, { recursive: true, force: true }); } catch {} } }
}
const proofFiles = new Map();
ipcMain.handle('output-proof', async(e, request) => {
  const opts=request?.opts, start=request?.start;
  if(!opts || !Number.isFinite(start) || start<0 || opts.quality==='audio') return {error:'Prova için geçerli video ve başlangıç seçin.'};
  if(exportOwner) return {error:'Devam eden işlemin tamamlanmasını bekleyin.'};
  const format=request.format;
  if(!['original','vertical','square'].includes(format) || !opts.formats?.includes(format)) return {error:'Çıktıda seçili bir video formatını kullanın.'};
  if(opts.track && format==='vertical' && !opts.framingPath) return {error:'Takipli prova için kadraj kontrol masasında yolu uygulayıp onaylayın.'};
  let total;
  try { total=opts.sequence?TimelineData.duration(TimelineData.validate(opts.sequence,opts.duration)):opts.trim?toSec(opts.trim.end)-toSec(opts.trim.start):opts.duration; }
  catch(err) { return {error:err.message}; }
  if(!Number.isFinite(total)||start>=total) return {error:'Prova başlangıcı çıktı süresinin dışında.'};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'trimtube-proof-'));
  const result=await performExport(e,{...opts,folder:dir,title:'Çıktı provası',formats:[format],proof:{start,duration:Math.min(5,total-start)}},'proof');
  if(!result.ok) { try { fs.rmSync(dir,{recursive:true,force:true}); } catch {} return result.cancelled?{cancelled:true}:{error:result.error}; }
  const id=path.basename(dir); proofFiles.set(id,dir);
  return {id,url:pathToFileURL(result.files[0]).href,duration:Math.min(5,total-start)};
});
ipcMain.handle('output-proof-cleanup',(e,id)=> {
  const dir=proofFiles.get(id); if(!dir) return;
  try {fs.rmSync(dir,{recursive:true,force:true});proofFiles.delete(id);} catch {}
});
ipcMain.handle('output-proof-cancel',()=> {
  if(exportOwner!=='proof') return;
  cancelRequested=true;
  if(currentProc) { if(process.platform==='win32') spawn('taskkill',['/pid',String(currentProc.pid),'/T','/F'],{windowsHide:true}); else currentProc.kill(); }
});
app.on('before-quit',()=> { for(const dir of proofFiles.values()) {try {fs.rmSync(dir,{recursive:true,force:true});} catch {}} });
async function exportMedia(e, opts, allocateSequenceDir) {
  if (subtitleReviewBusy) return { ok: false, error: 'Önce altyazı oluşturmayı tamamlayın veya iptal edin.' };
  if (opts.subtitle && opts.subtitle.source !== 'edited') return { ok: false, error: 'Altyazıyı önce oluşturun, metni kontrol edip onaylayın ve işi yeniden kuyruğa ekleyin.' };
  if (opts.subtitle?.source === 'edited') {
    try { opts.subtitle.srt = ReviewData.serialize(ReviewData.parse(opts.subtitle.srt, opts.trim ? toSec(opts.trim.end) - toSec(opts.trim.start) : opts.duration)); }
    catch (err) { return { ok: false, error: err.message }; }
  }
  if(opts.subtitle) opts.subtitle.words = ReviewData.alignedWords(ReviewData.parse(opts.subtitle.srt), opts.subtitle.words);
  if (opts.framingPath && !ReviewData.pathValid(opts.framingPath, opts.trim ? toSec(opts.trim.end) - toSec(opts.trim.start) : opts.duration)) return { ok: false, error: 'Kaydedilen kadraj yolu geçersiz.' };
  let { url, id, title, folder, quality, trim, vertical, duration, track, trackPoint, subtitle } = opts;
  if (opts.sequence) {
    opts.sequence = TimelineData.validate(opts.sequence, duration);
    const baseStart = trim ? toSec(trim.start) : 0, baseEnd = trim ? toSec(trim.end) : duration;
    if ((subtitle || opts.framingPath) && !TimelineData.covered(opts.sequence, baseStart, baseEnd)) return { ok: false, error: 'Kurgu parçaları onaylanan altyazı/kadraj aralığının dışında. Kaynakta tüm parçaları kapsayan aralığı seçip yeniden onaylayın.' };
    if (trackPoint && !opts.framingPath && Math.abs(opts.sequence[0].start - baseStart) > .01) return { ok: false, error: 'Kurgunun ilk parçası değişti. Kişi seçimini otomatiğe alın veya kadraj yolunu onaylayın.' };
    if (subtitle) {
      const cues = TimelineData.remapCues(ReviewData.parse(subtitle.srt, baseEnd - baseStart), opts.sequence, baseStart);
      if (!cues.length) return { ok: false, error: 'Kurgu parçalarında onaylı altyazı yok. Altyazıyı kapatın veya kaynak metnini kontrol edin.' };
      subtitle.srt = ReviewData.serialize(cues);
      subtitle.words = TimelineData.remapWords(subtitle.words, opts.sequence, baseStart);
    }
    if (opts.framingPath) opts.framingPath = TimelineData.remapPath(opts.framingPath, opts.sequence, baseStart);
  }
  cancelRequested = false;
  if (trackPoint && (![trackPoint.x, trackPoint.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))) return { ok: false, error: 'Kişi seçimi geçersiz. Önizlemede yeniden seçin.' };
  if (opts.watermark && !fs.existsSync(opts.watermark.file || '')) return { ok: false, error: 'Logo dosyası bulunamadı. Yeniden seçin.' };

  const isAudio = quality === 'audio';
  // Yerel dosya modu (Faz 8): indirme atlanır, dosya doğrudan işlenir
  const localFile = (opts.localFile && fs.existsSync(opts.localFile)) ? opts.localFile : null;
  // Geriye uyumluluk: formats gelmezse eski tekil vertical bayrağından türet
  const formats = (!isAudio && Array.isArray(opts.formats) && opts.formats.length)
    ? opts.formats.filter(f => FORMAT_DEFS[f])
    : [vertical && !isAudio ? 'vertical' : 'original'];
  const wantTrack = !isAudio && (track || opts.framingPath) && formats.includes('vertical');
  const hasVisual = !isAudio && formats.some(f => f !== 'gif');
  const wantSubs = !!subtitle && hasVisual; // altyazı gömme yeniden kodlama gerektirir
  // Marka öğeleri (Faz 6): logo/watermark + başlık metni
  const watermark = (hasVisual && opts.watermark && opts.watermark.file && fs.existsSync(opts.watermark.file)) ? opts.watermark : null;
  const titleText = (hasVisual && opts.titleText && String(opts.titleText).trim()) ? String(opts.titleText).trim() : null;
  const jobId = /^[a-f0-9]{12}$/.test(opts.jobId || '') ? opts.jobId : crypto.randomBytes(6).toString('hex');
  const safeTitle = Array.from(sanitizeName(title || 'video')).slice(0,100).join('').replace(/[. ]+$/,'') || 'video';
  const jobSuffix = opts.proof ? '' : ` [${jobId}]`;
  const needPost = !!opts.proof || !!opts.sequence || (isAudio && !!localFile) || !!trim || wantSubs || !!watermark || !!titleText || formats.some(f => f !== 'original') || formats.length > 1;

  // --- Basit durum: kesme/dönüştürme yok → doğrudan hedef klasöre indir ---
  if (!needPost) {
    if (localFile) {
      // Yerel dosyada hiçbir işlem seçilmemişse dosya olduğu gibi kopyalanır
      try {
        const target = uniquePath(path.join(folder, `${safeTitle}${jobSuffix}${path.extname(localFile)}`));
        fs.copyFileSync(localFile,target,fs.constants.COPYFILE_EXCL);
        return {ok:true,files:[target]};
      } catch (err) {
        return { ok: false, error: 'Dosya kopyalanamadı: ' + err.message };
      }
    }
    win.webContents.send('phase', 'download');
    const dl = await runYtdlp([...qualityArgs(quality), '-o', path.join(folder, `%(title).100B${jobSuffix}.%(ext)s`), '--no-overwrites', url]);
    if (cancelRequested) return { ok: false, cancelled: true };
    if (dl.code !== 0) return { ok: false, error: extractError(dl.stderr) };
    return { ok: true };
  }

  // --- Kesme/dönüştürme var: tam videoyu önbelleğe indir, yerelde ffmpeg ile işle ---
  // (Kesit indirme --download-sections yerine bu yol seçildi: tam indirme yt-dlp'nin
  // hızlı paralel indiricisini kullanır ve yerel kesme saniyeler sürer; ayrıca aynı
  // videodan ikinci klip önbellekten anında kesilir.)
  const cacheDir = path.join(app.getPath('userData'), 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  let cacheFile;
  if (localFile) {
    cacheFile = localFile; // yerel kaynak: indirme yok, dosya doğrudan işlenir
  } else {
    const sourceQuality = opts.sequence && isAudio ? 'best' : quality;
    const cacheName = `${id}_${sourceQuality}.${isAudio && !opts.sequence ? 'mp3' : 'mp4'}`;
    cacheFile = path.join(cacheDir, cacheName);

    if (!fs.existsSync(cacheFile)) {
      win.webContents.send('phase', 'download');
      const dl = await runYtdlp([...qualityArgs(sourceQuality), '-o', path.join(cacheDir, `${id}_${sourceQuality}.%(ext)s`), url]);
      if (cancelRequested) return { ok: false, cancelled: true };
      if (dl.code !== 0) return { ok: false, error: extractError(dl.stderr) };
      if (!fs.existsSync(cacheFile)) return { ok: false, error: 'İndirilen dosya bulunamadı.' };
      pruneCache(cacheDir, cacheName);
    } else {
      win.webContents.send('log', 'Video önbellekte bulundu, indirme atlandı.');
    }
  }

  if (opts.sequence) {
    win.webContents.send('phase', 'convert');
    win.webContents.send('log', `${opts.sequence.length} parça kurgu sırasıyla birleştiriliyor…`);
    const total = TimelineData.duration(opts.sequence);
    const assembled = await TimelineRender.assemble({ source: cacheFile, clips: opts.sequence, dir: allocateSequenceDir(), ffmpeg: FFMPEG, run: runProc, cancelled: () => cancelRequested, progress: line => {
      const m = line.match(/^out_time=(\d+):(\d+):([\d.]+)/);
      if (m) win.webContents.send('progress', Math.min(99, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / total * 100));
    } });
    if (assembled.cancelled) return { ok: false, cancelled: true };
    cacheFile = assembled.file; duration = assembled.duration; trim = null;
  }
  const clipSec = trim ? (toSec(trim.end) - toSec(trim.start)) : (duration || 0);

  // --- Altyazı hazırlığı: indir (önbellekten), kesim penceresine kaydır ---
  // Kişi takibi ve/veya altyazı gömme geçici klasörle çalışır (sendcmd/subtitles
  // filtrelerine Windows yolu vermek yerine cwd üzerinden göreli ad kullanılır)
  const tmpDir = (wantTrack || wantSubs || titleText) ? fs.mkdtempSync(path.join(os.tmpdir(), 'yt-trim-')) : null;
  const cleanupTmp = () => { if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} } };

  // Altyazı hazırsa format bazında MarginV ile filtre üretir (dikeyde daha yüksek konum)
  let subStyleBase = null;   // klasik/kutulu/dolgun → SRT + force_style yolu
  let subAnimWords = null;   // vurgulu/pop → kelime çizelgesi + ASS yolu (Faz 16-A)
  if (wantSubs) {
    // Only reviewed text is accepted; export never transcribes or fetches again.
    const content = subtitle.srt;
    if (ANIMATED_SUB_STYLES.has(subtitle.style) || CaptionStyles.get(subtitle.style)) {
      subAnimWords = subtitle.words?.length ? subtitle.words : srtToWords(content);
      if (!subAnimWords.length) { cleanupTmp(); return { ok: false, error: 'Altyazı kelimeleri bulunamadı.' }; }
    } else {
      fs.writeFileSync(path.join(tmpDir, 'subs.srt'), content, 'utf8');
      subStyleBase = SUBTITLE_STYLES[subtitle.style] || SUBTITLE_STYLES.klasik;
    }
  }
  const subBottom = Math.max(5, Math.min(45, Number(subtitle?.bottom) || 19));
  const subSide = Math.max(3, Math.min(30, Number(subtitle?.side) || 8));
  const subFilterFor = (bottom = subBottom, side = subSide) => subStyleBase
    ? `subtitles=subs.srt:force_style='${subStyleBase},MarginV=${Math.round(bottom * 2.88)},MarginL=${Math.round(side * 3.84)},MarginR=${Math.round(side * 3.84)}'`
    : '';

  // Ortak çıktı adı parçaları
  const baseSuffix = opts.sequence ? ' [kurgu]' : trim ? ` [${trim.start.replace(/:/g, '.')}-${trim.end.replace(/:/g, '.')}]` : '';
  const subSuffix = (subStyleBase || subAnimWords) ? ` [${CaptionStyles.get(subtitle.style)?.label || (Object.hasOwn(CaptionStyles.legacy,subtitle.style) ? CaptionStyles.legacy[subtitle.style] : 'altyazılı')}]` : '';
  const brandSuffix = (watermark || titleText) ? ' [marka]' : '';
  const targetFor = (fmt, tracked) => {
    // GIF'e altyazı/marka uygulanmadığından adına da o etiketler girmez
    if (fmt === 'gif') return uniquePath(path.join(folder, `${safeTitle}${baseSuffix} [gif]${jobSuffix}.gif`));
    const fmtSuffix = fmt === 'vertical' ? (tracked ? ' [9x16 takipli]' : ' [9x16]') : FORMAT_DEFS[fmt].suffix;
    return uniquePath(path.join(folder, `${safeTitle}${baseSuffix}${fmtSuffix}${subSuffix}${brandSuffix}${jobSuffix}.${isAudio ? 'mp3' : 'mp4'}`));
  };

  // Orijinal format için kaynak boyutu (watermark/başlık oransal ölçeği); yalnızca
  // gerektiğinde ve bir kez sorgulanır
  let srcDims = null;
  const outDimsFor = async (fmt) => {
    if (fmt === 'vertical') return { w: 1080, h: 1920 };
    if (fmt === 'square') return { w: 1080, h: 1080 };
    if (!srcDims) srcDims = await probeDims(cacheFile);
    return srcDims;
  };

  let ffSpeed = 0; // ffmpeg -progress çıktısındaki speed= alanı (ör. 3.5x)
  const ffProgress = (line) => {
    const sp = line.match(/^speed=\s*([\d.]+)x/);
    if (sp) { ffSpeed = parseFloat(sp[1]); return; }
    const m = line.match(/^out_time=(\d+):(\d+):(\d+)/);
    if (m && clipSec > 0) {
      const t = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
      win.webContents.send('progress', Math.min(99.9, (t / clipSec) * 100));
      if (ffSpeed > 0) {
        const remain = Math.max(0, Math.round((clipSec - t) / ffSpeed));
        const mm = Math.floor(remain / 60);
        const ss = remain % 60;
        win.webContents.send('eta', `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`);
      }
    }
  };

  // --- Ses (MP3): tek çıktı, yeniden kodlamasız kesim ---
  if (isAudio) {
    const target = targetFor('original', false);
    const inputArgs = [];
    if (trim) inputArgs.push('-ss', trim.start);
    inputArgs.push('-i', cacheFile);
    if (trim) inputArgs.push('-t', String(clipSec));
    win.webContents.send('phase', 'convert');
    win.webContents.send('progress', 0);
    // Önbellekteki yt-dlp çıktısı zaten mp3 → kayıpsız kopya yeterli;
    // yerel video kaynağından ise ses MP3'e kodlanmalı
    const codecArgs = localFile || opts.sequence ? ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'] : ['-c', 'copy'];
    const ff = await runProc(FFMPEG, ['-y', ...inputArgs, ...codecArgs, '-progress', 'pipe:1', '-nostats', target], ffProgress);
    cleanupTmp();
    if (cancelRequested) { try { fs.rmSync(target, { force: true }); } catch {} return { ok: false, cancelled: true }; }
    if (ff.code !== 0) return { ok: false, error: 'Kesme başarısız:\n' + ff.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
    return { ok: true, files: [target] };
  }

  try {
    // --- Kişi takibi ön hazırlığı (yalnızca 9:16 çıktısı için) ---
    // Kesit bir kez tmp'e alınır, tracker bir kez çalışır; 9:16 sendcmd ile
    // dinamik, diğer formatlar merkez kadrajla üretilir.
    let trackClipFile = null;
    let trackReady = false;
    if (wantTrack) {
      trackClipFile = cacheFile;
      if (trim) {
        trackClipFile = path.join(tmpDir, 'clip.mp4');
        win.webContents.send('phase', 'convert');
        win.webContents.send('progress', 0);
        const cut = await runEncodeWithFallback((hwaccel, venc) => [
          '-y', ...hwaccel, '-ss', trim.start, '-i', cacheFile, '-t', String(clipSec),
          ...venc, '-c:a', 'copy',
          '-progress', 'pipe:1', '-nostats', trackClipFile
        ], 18, ffProgress);
        if (cancelRequested) { cleanupTmp(); return { ok: false, cancelled: true }; }
        if (cut.code !== 0) { cleanupTmp(); return { ok: false, error: 'Kesme başarısız:\n' + cut.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join('\n') }; }
      }

      if (opts.framingPath) {
        const dims = await probeDims(trackClipFile);
        const maxX = Math.max(0, dims.w - Math.min(dims.w, dims.h * 9 / 16));
        fs.writeFileSync(path.join(tmpDir, 'cmds.txt'), opts.framingPath.map(p => `${p.t.toFixed(3)} crop x ${Math.round(Math.min(maxX, p.x * dims.w))};`).join('\n'));
      } else {
      win.webContents.send('phase', 'track');
      win.webContents.send('progress', 0);
      const trackArgs = [...TRACKER.prefix, trackClipFile, '--out', path.join(tmpDir, 'cmds.txt'), '--boxes-out', path.join(tmpDir, 'boxes.txt'), '--motion', ['calm', 'responsive'].includes(opts.trackMotion) ? opts.trackMotion : 'balanced'];
      if (opts.speakerMode) {
        // Aktif konuşanı takip (Faz 10): sesi mono wav'a çıkarıp konuşmacı moduna ver
        const wav = path.join(tmpDir, 'track.wav');
        await runProc(FFMPEG, ['-y', '-i', trackClipFile, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], () => {});
        trackArgs.push('--speaker');
        if (fs.existsSync(wav)) trackArgs.push('--audio', wav);
      } else if (trackPoint) {
        trackArgs.push('--point', `${trackPoint.x.toFixed(4)},${trackPoint.y.toFixed(4)}`);
      }
      // Paketlenmiş: donmuş tracker ikilisi; geliştirme: python + tracker.py
      const tr = await runProc(TRACKER.cmd, trackArgs, (line) => {
        const m = line.match(/^PROGRESS (\d+)/);
        if (m) win.webContents.send('progress', Math.min(99.9, +m[1]));
        else if (line.startsWith('WARN')) win.webContents.send('log', line);
      });
      if (cancelRequested) { cleanupTmp(); return { ok: false, cancelled: true }; }
      if (tr.code !== 0 || !fs.existsSync(path.join(tmpDir, 'cmds.txt'))) {
        cleanupTmp();
        return { ok: false, error: trackerErrorMessage(tr.stderr) };
      }
      const trackedBoxes = fs.readFileSync(path.join(tmpDir, 'boxes.txt'), 'utf8').trim().split(/\r?\n/);
      if (!trackedBoxes.some(line => line.trim().split(/\s+/).length === 5)) { cleanupTmp(); return { ok: false, error: 'Bu kesitte kişi bulunamadı. Kişiyi işaretleyin veya farklı bir başlangıç seçin.' }; }
      }
      trackReady = true;
    }

    // --- Format döngüsü: seçilen her format ayrı dosya üretir ---
    win.webContents.send('phase', 'convert');
    let cuts = [];
    if (subAnimWords && CaptionStyles.get(subtitle.style)) {
      win.webContents.send('log','Altyazı için sahne geçişleri bulunuyor…');
      let offset=0;
      const joins=(opts.sequence || []).slice(0,-1).map(clip=>(offset+=clip.end-clip.start));
      cuts=await SubtleOverlay.sceneCuts({ffmpeg:FFMPEG,run:runProc,source:cacheFile,
        start:trim?toSec(trim.start):0,duration:clipSec,joins,cancelled:()=>cancelRequested});
      if(cancelRequested){cleanupTmp();return {ok:false,cancelled:true};}
    }
    const outFiles = []; // üretilen dosyalar (toast'taki "Sıkıştır" kısayolu için)
    for (let i = 0; i < formats.length; i++) {
      const fmt = formats[i];
      const def = FORMAT_DEFS[fmt];
      const tracked = fmt === 'vertical' && trackReady;
      const target = targetFor(fmt, tracked);
      if (formats.length > 1) win.webContents.send('log', `Format ${i + 1}/${formats.length}: ${def.label}${tracked ? ' (takipli)' : ''}`);
      win.webContents.send('progress', 0);

      // GIF: kendi tek geçişli yolu (palettegen/paletteuse), venc/ses devre dışı
      if (fmt === 'gif') {
        const gf = await runProc(FFMPEG, [
          '-y', ...(trim ? ['-ss', trim.start] : []), '-i', cacheFile,
          '-filter_complex', 'fps=12,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer',
          '-an', ...(trim ? ['-t', String(clipSec)] : []),
          '-progress', 'pipe:1', '-nostats', target
        ], ffProgress);
        if (cancelRequested) {
          try { fs.rmSync(target, { force: true }); } catch {}
          cleanupTmp();
          return { ok: false, cancelled: true };
        }
        if (gf.code !== 0) {
          cleanupTmp();
          return { ok: false, error: 'GIF formatı başarısız:\n' + gf.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
        }
        outFiles.push(target);
        continue;
      }

      const outDims = (watermark || titleText || subAnimWords) ? await outDimsFor(fmt) : null;

      // Temel görüntü filtre zinciri: kadraj → altyazı → başlık (hepsi [0:v] üzerinde)
      const baseParts = [];
      if (tracked) {
        baseParts.push('sendcmd=f=cmds.txt,crop=w=min(iw\\,ih*9/16):h=ih:x=(iw-ow)/2:y=0,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2');
      } else if (def.vf) {
        baseParts.push(def.vf);
      }
      // Animasyonlu stil: format başına ASS üretilir (PlayRes = çıktı boyutu,
      // MarginV formata göre ölçekli); statik stiller SRT + force_style yolunda
      const layout = opts.publishLayouts?.[fmt];
      const bottom = Number.isFinite(layout?.bottom) ? Math.max(5,Math.min(45,layout.bottom)) : subBottom;
      const side = Number.isFinite(layout?.side) ? Math.max(3,Math.min(30,layout.side)) : subSide;
      const nativeStyle = subAnimWords && CaptionStyles.get(subtitle.style);
      let overlayFile = null, behindFile = null, maskFile = null;
      if (nativeStyle) {
        const layers = await SubtleOverlay.render({
          dir:path.join(tmpDir,`subtle_${fmt}`), id:subtitle.style, appearance:subtitle.appearance,
          layout, words:subAnimWords, dims:outDims, total:clipSec, cuts,
          matte:()=>SubtleOverlay.personMatte({dir:tmpDir,source:tracked?trackClipFile:cacheFile,
            seek:!tracked&&trim?['-ss',trim.start]:[],filters:baseParts,offset:opts.proof?.start||0,
            length:opts.proof?.duration||clipSec,ffmpeg:FFMPEG,python:resolvePython(),captionTool:CAPTION_TOOL,run:runProc,cancelled:()=>cancelRequested}),
          start:opts.proof?.start || 0, duration:opts.proof?.duration || clipSec,
          python:resolvePython(), captionTool:CAPTION_TOOL, ffmpeg:FFMPEG, run:runProc,
          cancelled:()=>cancelRequested, notify:message=>win.webContents.send('log',message)
        });
        if (cancelRequested) { cleanupTmp(); return {ok:false,cancelled:true}; }
        if (!layers?.front) throw Error('Subtle altyazı katmanı oluşturulamadı.');
        overlayFile=layers.front; behindFile=layers.behind; maskFile=layers.behind?layers.mask:null;
      } else {
        const sf = subAnimWords
          ? 'subtitles=' + writeKaraokeAss(tmpDir,subAnimWords,subtitle.style,outDims,bottom*2.88,`anim_${fmt}.ass`,side)
          : subFilterFor(bottom,side);
        if (sf) baseParts.push(sf);
      }
      if (titleText) writeTitleAss(tmpDir,titleText,outDims,Number(opts.titleSeconds)||3);
      if (titleText && !overlayFile) baseParts.push('subtitles=title.ass');
      const baseChain = baseParts.join(',');

      // Takipli çıktı, önceden kesilmiş klipten okur (-ss gerekmez);
      // diğerleri önbellekteki tam videodan -ss ile hızlı sarar. -t her zaman
      // çıktı seçeneği olarak (target'tan hemen önce) verilir ki watermark
      // ikinci girdisi araya girince yanlışlıkla ona uygulanmasın.
      const mainInput = tracked
        ? ['-i', trackClipFile]
        : [...(trim ? ['-ss', trim.start] : []), '-i', cacheFile];
      const durArg = opts.proof ? ['-ss',String(opts.proof.start),'-t',String(opts.proof.duration)] : (!tracked && trim) ? ['-t', String(clipSec)] : [];

      // Watermark: ikinci girdi (logo) + filter_complex overlay; yoksa düz -vf
      const buildArgs = (hwaccel, venc) => {
        if (overlayFile) {
          const offset=opts.proof?.start||0;
          const filters = [];
          let base='base';
          if(maskFile) {
            filters.push(`[0:v]${baseChain||'null'},split[base][person]`,
              `[2:v]setpts=PTS-STARTPTS+${offset}/TB[back]`,
              `[3:v]scale=${outDims.w}:${outDims.h},format=gray,setpts=PTS-STARTPTS+${offset}/TB[mask]`,
              '[base][back]overlay=eof_action=pass:repeatlast=0[backdrop]',
              '[person]format=yuva420p[personAlpha]',
              '[personAlpha][mask]alphamerge=eof_action=pass:repeatlast=0[foreground]',
              '[backdrop][foreground]overlay=eof_action=pass:repeatlast=0[masked]');
            base='masked';
          } else filters.push(`[0:v]${baseChain||'null'}[base]`);
          filters.push(`[1:v]setpts=PTS-STARTPTS+${offset}/TB[caption]`,
            `[${base}][caption]overlay=eof_action=pass:repeatlast=0[captioned]`);
          let output = 'captioned';
          if (titleText) { filters.push('[captioned]subtitles=title.ass[branded]'); output='branded'; }
          if (watermark) {
            const pad=Math.round(outDims.w*.03);
            const height=Math.round(outDims.h*Math.min(20,Math.max(4,Number(watermark.size)||9))/100);
            filters.push(`[${maskFile?4:2}:v]scale=${Math.round(outDims.w*.35)}:${height}:force_original_aspect_ratio=decrease[wm]`);
            filters.push(`[${output}][wm]overlay=${watermarkOverlayExpr(watermark.position,pad)}[out]`);
            output='out';
          }
          return ['-y',...hwaccel,...mainInput,'-i',overlayFile,...(maskFile?['-i',behindFile,'-i',maskFile]:[]),...(watermark?['-i',watermark.file]:[]),
            '-filter_complex',filters.join(';'),'-map',`[${output}]`,'-map','0:a?',...venc,
            '-c:a','aac','-b:a','192k',...durArg,'-progress','pipe:1','-nostats',target];
        }
        if (watermark) {
          const pad = Math.round(outDims.w * 0.03);
          const logoFraction = Math.min(20, Math.max(4, Number(watermark.size) || 9)) / 100;
          const logoH = Math.round(outDims.h * logoFraction);
          const logoMaxW = Math.round(outDims.w * 0.35);
          const overlay = watermarkOverlayExpr(watermark.position, pad);
          const chain = `[0:v]${baseChain || 'null'}[base];[1:v]scale=${logoMaxW}:${logoH}:force_original_aspect_ratio=decrease[wm];[base][wm]overlay=${overlay}[out]`;
          return ['-y', ...hwaccel, ...mainInput, '-i', watermark.file,
            '-filter_complex', chain, '-map', '[out]', '-map', '0:a?',
            ...venc, '-c:a', 'aac', '-b:a', '192k', ...durArg,
            '-progress', 'pipe:1', '-nostats', target];
        }
        const vf = baseChain ? ['-vf', baseChain] : [];
        return ['-y', ...hwaccel, ...mainInput, ...vf,
          ...venc, '-c:a', 'aac', '-b:a', '192k', ...durArg,
          '-progress', 'pipe:1', '-nostats', target];
      };

      const ff = await runEncodeWithFallback(buildArgs, 20, ffProgress, tmpDir || undefined);

      if (cancelRequested) {
        try { fs.rmSync(target, { force: true }); } catch {}
        cleanupTmp();
        return { ok: false, cancelled: true };
      }
      if (ff.code !== 0) {
        cleanupTmp();
        return { ok: false, error: `${def.label} formatı başarısız:\n` + ff.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
      }
      outFiles.push(target);
    }

    cleanupTmp();
    return { ok: true, files: outFiles };
  } catch (err) {
    cleanupTmp();
    return { ok: false, error: err.message };
  }
}

ipcMain.handle('cancel', () => {
  cancelRequested = true;
  if (currentProc) {
    // Windows'ta ffmpeg gibi alt süreçlerin de kapanması için süreç ağacını öldür
    spawn('taskkill', ['/pid', String(currentProc.pid), '/T', '/F'], { windowsHide: true });
  }
});

// --- Faz 8: kadraj yolu önizlemesi ---
// Kişi takibinin üreteceği 9:16 kırpma penceresini render'a girmeden görmek
// için: seçili aralık düşük çözünürlükte (480p) geçici bir klibe alınır,
// tracker.py render'dakiyle AYNI sözleşmeyle çalıştırılır ve cmds.txt
// normalize edilmiş {t, x} dizisi olarak renderer'a döner; renderer bunu
// önizleme videosunun üzerine canlı bindirir.
//
// İndirme/kesme işlerinden bağımsız kendi süreç takibini kullanır (currentProc'a
// dokunmaz — İptal butonu kadraj önizlemesini, önizleme iptali de indirmeyi öldürmesin).
let trackPrevProc = null;
let trackPrevCancelled = false;
// Üretilen 480p klip + veri klasörü modal kapanana kadar tutulur (modal onu
// file:// ile oynatır); yeni istekte ve kapanışta temizlenir.
let trackPrevTmpDir = null;

function cleanupTrackPrevTmp() {
  if (trackPrevTmpDir) {
    try { fs.rmSync(trackPrevTmpDir, { recursive: true, force: true }); } catch {}
    trackPrevTmpDir = null;
  }
}

function runPreviewProc(cmd, args, onLine) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv });
    trackPrevProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (trackPrevProc === proc) trackPrevProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (trackPrevProc === proc) trackPrevProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('track-preview-cancel', () => {
  trackPrevCancelled = true;
  if (trackPrevProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(trackPrevProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { trackPrevProc.kill(); } catch {}
    }
  }
});

// Modal kapanınca tutulan geçici klip/veri klasörünü sil
ipcMain.handle('track-preview-cleanup', () => { cleanupTrackPrevTmp(); });

let trackPreviewJobActive = false;
ipcMain.handle('track-preview', async (e, { url, videoId, localFile, start, duration, trackPoint, speakerMode, trackMotion, tracking = true }) => {
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0) return { error: 'Önizleme aralığı geçersiz.' };
  if (trackPoint && ![trackPoint.x, trackPoint.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return { error: 'Kişi seçimi geçersiz.' };
  if (trackPreviewJobActive) return { error: 'Önceki kadraj analizi kapanıyor. Birkaç saniye sonra yeniden deneyin.' };
  trackPrevCancelled = false;
  cleanupTrackPrevTmp(); // önceki önizlemenin klibini bırak
  // Kaynak önceliği: yerel dosya > önbellekteki tam video > 360p önizleme akışı
  const local = (localFile && fs.existsSync(localFile)) ? localFile : findCachedMedia(videoId);
  const input = local || previewInput(url, videoId);
  if (!input) return { error: 'Önizleme için kaynak bulunamadı.' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-trackprev-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
  const send = (p) => { try { win.webContents.send('track-preview-progress', p); } catch {} };

  trackPreviewJobActive = true;
  try {
    // 1) Aralığı 480p'ye küçültülmüş sessiz geçici klibe al — tracker zaten
    //    480p üzerinde çalışır, tam çözünürlük yalnızca gereksiz yük olur.
    //    Modal bu klibi file:// ile oynatacağı için tarayıcının çözebildiği
    //    yuv420p + faststart ile yazılır.
    const clip = path.join(tmpDir, 'prev.mp4');
    send({ stage: 'extract' });
    // Ses de dahil edilir: modal önizlemesinde kullanıcı sesi duyar (daha doğru
    // kesim/kadraj kontrolü). Takip (tracker.py) sesi kullanmaz; ekstra yük düşük.
    const ex = await runPreviewProc(FFMPEG, [
      '-y', '-ss', String(start), '-i', input, '-t', String(duration),
      '-vf', 'scale=-2:480', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-c:a', 'aac', '-b:a', '128k',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      clip
    ], () => {});
    if (trackPrevCancelled) { cleanup(); return { cancelled: true }; }
    if (ex.code !== 0 || !fs.existsSync(clip)) {
      cleanup();
      return { error: 'Aralık hazırlanamadı:\n' + ex.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join('\n') };
    }

    // 2) tracker.py — render'daki takiple aynı kod; ek olarak takip kutusu yolu
    const cmds = path.join(tmpDir, 'cmds.txt');
    const boxesFile = path.join(tmpDir, 'boxes.txt');
    const args = [...TRACKER.prefix, clip, '--out', cmds, '--boxes-out', boxesFile, '--motion', ['calm', 'responsive'].includes(trackMotion) ? trackMotion : 'balanced'];
    if (speakerMode) {
      // Aktif konuşanı takip: 480p klibin sesini wav'a çıkarıp ver
      const wav = path.join(tmpDir, 'prev.wav');
      await runPreviewProc(FFMPEG, ['-y', '-i', clip, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], () => {});
      args.push('--speaker');
      if (fs.existsSync(wav)) args.push('--audio', wav);
    } else if (trackPoint) {
      args.push('--point', `${trackPoint.x.toFixed(4)},${trackPoint.y.toFixed(4)}`);
    }
    const tr = tracking ? await runPreviewProc(TRACKER.cmd, args, (line) => {
      const m = line.match(/^PROGRESS (\d+)/);
      if (m) send({ stage: 'track', pct: +m[1] });
    }) : { code: 0 };
    if (!tracking) { const d = await probeDims(clip); fs.writeFileSync(cmds, `0 crop x ${Math.round(Math.max(0, (d.w - d.h * 9 / 16) / 2))};`); }
    if (trackPrevCancelled) { cleanup(); return { cancelled: true }; }
    if (tr.code !== 0 || !fs.existsSync(cmds)) {
      cleanup();
      return { error: trackerErrorMessage(tr.stderr) };
    }

    // 3) cmds.txt → normalize kadraj yolu: x = pencerenin SOL kenarı / kaynak
    //    genişliği; cropW = pencere genişliği / kaynak genişliği (0-1)
    const dims = await probeDims(clip);
    const pathArr = [];
    for (const line of fs.readFileSync(cmds, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([\d.]+)\s+crop\s+x\s+(\d+);/);
      if (m) pathArr.push({ t: +m[1], x: (+m[2]) / dims.w });
    }
    if (!pathArr.length) { cleanup(); return { error: 'Takip verisi üretilemedi.' }; }

    // 4) boxes.txt → takip edilen kişinin normalize kutu yolu (maske için)
    const boxes = [];
    try {
      for (const line of fs.readFileSync(boxesFile, 'utf8').split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 5) {
          boxes.push({ t: +parts[0], x: +parts[1], y: +parts[2], w: +parts[3], h: +parts[4] });
        } else if (parts.length === 2 && parts[1] === '-') {
          boxes.push({ t: +parts[0], x: null }); // bu anda kişi görünmüyor
        }
      }
    } catch {}

    // Klibi (ve veriyi) tut: modal file:// ile oynatacak. Modal kapanınca
    // track-preview-cleanup ile silinir; yeni istekte de üstte temizlenir.
    trackPrevTmpDir = tmpDir;
    return {
      path: pathArr,
      cropW: Math.min(1, (dims.h * 9 / 16) / dims.w),
      sourceAspect: dims.w / dims.h,
      coverage: boxes.length ? Math.round(100 * boxes.filter(b => b.x !== null).length / boxes.length) : 0,
      boxes,
      clipUrl: pathToFileURL(clip).href
    };
  } catch (err) {
    cleanup();
    return { error: err.message };
  } finally {
    trackPreviewJobActive = false;
  }
});

// --- Faz 11: Sıkıştırma (Compress) ---
// Üretilen (veya herhangi bir yerel) videoyu görsel olarak kayıpsız biçimde
// yeniden kodlayıp küçültür. Render, kalite hedefli donanım kodlayıcılarla
// bitrate tavanı olmadan şişkin dosyalar üretebildiğinden burada bilinçli
// olarak CPU kodlayıcı (libx264/libx265) kullanılır: aynı görsel kalitede
// belirgin küçülme sağlar, kesim hızını etkilemez (ayrı ve isteğe bağlı adım).
// İndirme/kesme işlerinden bağımsız kendi süreç takibini kullanır (currentProc'a
// dokunmaz — İptal butonu sıkıştırmayı, Durdur da indirmeyi öldürmesin).
let compressProc = null;
let compressCancelled = false;

function runCompressProc(args, onLine, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true, env: procEnv, cwd });
    compressProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (compressProc === proc) compressProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (compressProc === proc) compressProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('compress-cancel', () => {
  compressCancelled = true;
  if (compressProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(compressProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { compressProc.kill(); } catch {}
    }
  }
});

// Çakışmayan çıktı yolu: ad.mp4 → ad-2.mp4 → ad-3.mp4 …
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const dir = path.dirname(p);
  const ext = path.extname(p);
  const base = path.basename(p, ext);
  for (let i = 2; ; i++) {
    const cand = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
}

// Ses akışının bitrate'ini (kb/s) ffmpeg -i stderr'inden okur; bulunamazsa
// uygulamanın kendi çıktılarındaki varsayılan (192) kullanılır.
function probeAudioKbps(file) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', file], { windowsHide: true, env: procEnv });
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d.toString('utf8'); });
    proc.on('close', () => {
      const m = buf.match(/Audio:.*?(\d+) kb\/s/);
      resolve(m ? +m[1] : 192);
    });
    proc.on('error', () => resolve(192));
  });
}

// mode: 'quality' (görsel kayıpsız, CRF) | 'size' (hedef MB, two-pass)
ipcMain.handle('compress-video', async (e, { file, mode, targetMB, hevc }) => {
  compressCancelled = false;
  if (!file || !fs.existsSync(file)) return { error: 'Dosya bulunamadı.' };
  const meta = await probeMedia(file);
  if (!meta.duration || !meta.w) return { error: 'Video bilgisi okunamadı — dosya bozuk veya desteklenmiyor olabilir.' };
  const beforeBytes = fs.statSync(file).size;

  const target = uniquePath(path.join(
    path.dirname(file),
    `${path.basename(file, path.extname(file))} [sıkıştırılmış].mp4`
  ));
  // Two-pass log dosyaları buraya yazılır (göreli adla, cwd=tmpDir — boşluklu
  // yollarda x265-params ayrıştırma sorunlarından kaçınmak için)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-compress-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };

  const send = (p) => { try { win.webContents.send('compress-progress', p); } catch {} };
  // İlerleme: out_time / toplam süre; two-pass'te 1. geçiş %0-50, 2. geçiş %50-100
  const progressFor = (base, span) => {
    let speed = 0;
    return (line) => {
      const sp = line.match(/^speed=\s*([\d.]+)x/);
      if (sp) { speed = parseFloat(sp[1]); return; }
      const m = line.match(/^out_time=(\d+):(\d+):(\d+)/);
      if (m) {
        const t = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
        const pct = base + Math.min(1, t / meta.duration) * span;
        let eta = null;
        if (speed > 0) {
          const remain = Math.max(0, Math.round((meta.duration - t) / speed));
          eta = `${String(Math.floor(remain / 60)).padStart(2, '0')}:${String(remain % 60).padStart(2, '0')}`;
        }
        send({ pct: Math.min(99.9, pct), eta });
      }
    };
  };

  const common = ['-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats'];

  try {
    if (mode === 'size') {
      // Hedef boyut: video bitrate = toplam bütçe − ses bütçesi (ses kopyalanır)
      const audioKbps = await probeAudioKbps(file);
      const videoKbps = Math.floor((targetMB * 8192) / meta.duration - audioKbps);
      if (videoKbps < 150) { cleanup(); return { error: 'Hedef boyut bu süre için çok küçük — daha büyük bir değer girin.' }; }
      const venc = hevc
        ? ['-c:v', 'libx265', '-preset', 'medium', '-b:v', `${videoKbps}k`, '-tag:v', 'hvc1']
        : ['-c:v', 'libx264', '-preset', 'slow', '-b:v', `${videoKbps}k`];
      const passArg = (n) => hevc
        ? ['-x265-params', `pass=${n}:stats=x265stats`]
        : ['-pass', String(n), '-passlogfile', 'ff2pass'];

      const p1 = await runCompressProc(
        ['-y', '-i', file, ...venc, ...passArg(1), '-an', '-f', 'null', '-progress', 'pipe:1', '-nostats', '-'],
        progressFor(0, 50), tmpDir
      );
      if (compressCancelled) { cleanup(); return { cancelled: true }; }
      if (p1.code !== 0) { cleanup(); return { error: 'Sıkıştırma (1. geçiş) başarısız:\n' + p1.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join('\n') }; }

      const p2 = await runCompressProc(
        ['-y', '-i', file, ...venc, ...passArg(2), '-c:a', 'copy', ...common, target],
        progressFor(50, 50), tmpDir
      );
      if (compressCancelled) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { cancelled: true }; }
      if (p2.code !== 0) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { error: 'Sıkıştırma (2. geçiş) başarısız:\n' + p2.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join('\n') }; }
    } else {
      // Görsel kayıpsız: CRF tabanlı tek geçiş; ses kayıpsız kopya
      const venc = hevc
        ? ['-c:v', 'libx265', '-preset', 'medium', '-crf', '20', '-tag:v', 'hvc1']
        : ['-c:v', 'libx264', '-preset', 'slow', '-crf', '18'];
      const r = await runCompressProc(
        ['-y', '-i', file, ...venc, '-c:a', 'copy', ...common, target],
        progressFor(0, 100), tmpDir
      );
      if (compressCancelled) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { cancelled: true }; }
      if (r.code !== 0) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { error: 'Sıkıştırma başarısız:\n' + r.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join('\n') }; }
    }

    cleanup();
    const afterBytes = fs.statSync(target).size;
    return { ok: true, outFile: target, beforeBytes, afterBytes };
  } catch (err) {
    try { fs.rmSync(target, { force: true }); } catch {}
    cleanup();
    return { error: err.message };
  }
});

// --- Faz 13: Kurgu Motoru — Akıllı Kırpma (Smart Trim) ---
// Whisper kelime zaman damgalarından sessizlik ve dolgu kelime (ıı, eee, hmm…)
// adayları çıkarır; kullanıcı onayladıktan sonra ffmpeg trim/atrim/concat filtre
// zinciriyle (dosyasız, kare-hassas) tek dosyada birleştirir. Bu zincir aynı
// zamanda Faz 15/16'nın (Moodlar, J/L-cut) ihtiyaç duyacağı montaj altyapısının
// ilk halidir. İndirme/sıkıştırma işlerinden bağımsız kendi süreç takibini
// kullanır (compress ile aynı desen — Durdur bunu, bu da Durdur'u öldürmesin).
let smartTrimProc = null;
let smartTrimCancelled = false;

function runSmartTrimProc(cmd, args, onLine, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv, cwd });
    smartTrimProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (smartTrimProc === proc) smartTrimProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (smartTrimProc === proc) smartTrimProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('smarttrim-cancel', () => {
  smartTrimCancelled = true;
  if (smartTrimProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(smartTrimProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { smartTrimProc.kill(); } catch {}
    }
  }
});

// Temiz/anlamsız dolgu sesleri — "yani/şey/işte" gibi gerçek anlam taşıyabilecek
// kelimeler bilinçli olarak dışarıda bırakıldı (yanlış-pozitif riski).
const FILLER_WORDS = new Set(['ıı', 'ııı', 'eee', 'ee', 'öö', 'aa', 'ahh', 'hmm', 'hm', 'hıı', 'hı']);

function normalizeWord(w) {
  return String(w || '')
    .trim()
    .toLocaleLowerCase('tr')
    .replace(/^[.,!?;:…"'“”‘’]+|[.,!?;:…"'“”‘’]+$/g, '');
}

// Kelime dizisinden sessizlik + dolgu kelime adaylarını çıkarır; bitişik/örtüşen
// adaylar (epsilon 0.05s) tek adaya birleştirilir.
function buildSmartTrimCandidates(words, duration, threshold, includeFillers) {
  const raw = [];
  let prevEnd = 0;
  for (const w of words) {
    const gap = w.start - prevEnd;
    if (gap >= threshold) raw.push({ type: 'silence', start: prevEnd, end: w.start });
    if (includeFillers && FILLER_WORDS.has(normalizeWord(w.word))) {
      raw.push({ type: 'filler', start: w.start, end: w.end, text: w.word.trim() });
    }
    prevEnd = Math.max(prevEnd, w.end);
  }
  const trailingGap = duration - prevEnd;
  if (trailingGap >= threshold) raw.push({ type: 'silence', start: prevEnd, end: duration });

  raw.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const c of raw) {
    const last = merged[merged.length - 1];
    if (last && c.start - last.end <= 0.05) {
      last.end = Math.max(last.end, c.end);
      // Sessizlik+dolgu çakışırsa dolgu bilgisini koru (kullanıcıya daha anlamlı)
      if (c.type === 'filler' && last.type === 'silence') { last.type = 'filler'; last.text = c.text; }
    } else {
      merged.push({ ...c });
    }
  }
  return merged.map((c, i) => ({ id: i, type: c.type, start: +c.start.toFixed(2), end: +c.end.toFixed(2), text: c.text }));
}

ipcMain.handle('smarttrim-analyze', async (e, { file, model, threshold, includeFillers }) => {
  smartTrimCancelled = false;
  if (!file || !fs.existsSync(file)) return { error: 'Dosya bulunamadı.' };
  const meta = await probeMedia(file);
  if (!meta.duration || !meta.w) return { error: 'Video bilgisi okunamadı — dosya bozuk veya desteklenmiyor olabilir.' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-smarttrim-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
  const send = (p) => { try { win.webContents.send('smarttrim-progress', p); } catch {} };

  try {
    send({ stage: 'audio', pct: 0 });
    const audioFile = path.join(tmpDir, 'aud.wav');
    const ex = await runSmartTrimProc(FFMPEG, ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioFile], () => {});
    if (smartTrimCancelled) { cleanup(); return { cancelled: true }; }
    if (ex.code !== 0 || !fs.existsSync(audioFile)) { cleanup(); return { error: 'Ses çıkarılamadı.' }; }

    send({ stage: 'model', pct: 0 });
    const modelDir = path.join(app.getPath('userData'), 'whisper-models');
    fs.mkdirSync(modelDir, { recursive: true });
    const wordsJson = path.join(tmpDir, 'words.json');
    const throwawaySrt = path.join(tmpDir, 'throwaway.srt');
    const pythonCmd = resolvePython();
    let errLine = '';
    const tr = await runSmartTrimProc(pythonCmd, [
      path.join(__dirname, 'subtitle.py'), audioFile,
      '--out', throwawaySrt, '--words-out', wordsJson, '--model', model || 'small', '--model-dir', modelDir
    ], (line) => {
      const m = line.match(/^PROGRESS (\d+)/);
      if (m) { send({ stage: 'transcribe', pct: +m[1] }); return; }
      if (line.startsWith('STATUS model')) send({ stage: 'model', pct: 0 });
      else if (line.startsWith('STATUS transcribe')) send({ stage: 'transcribe', pct: 0 });
      else if (line.startsWith('ERROR ')) errLine = line.slice(6).trim();
    });
    if (smartTrimCancelled) { cleanup(); return { cancelled: true }; }
    if (tr.code !== 0 || !fs.existsSync(wordsJson)) {
      let msg = errLine;
      if (!msg) {
        if (/ENOENT/.test(tr.stderr)) msg = 'Python bulunamadı. Akıllı kırpma için Python 3 kurulu olmalı.';
        else msg = tr.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join('\n') || 'Bilinmeyen hata.';
      }
      cleanup();
      return { error: 'Analiz başarısız: ' + msg };
    }

    const data = JSON.parse(fs.readFileSync(wordsJson, 'utf8'));
    const candidates = buildSmartTrimCandidates(data.words || [], meta.duration, threshold || 0.7, includeFillers !== false);
    cleanup();
    return { ok: true, duration: meta.duration, candidates };
  } catch (err) {
    cleanup();
    return { error: err.message };
  }
});

// cuts: [{start,end}] (kaldırılacak aralıklar) → tümleyeni alıp keep segmentlerini
// hesaplar; birbirine değen/örtüşen kesimler birleştirilir, çok kısa kalıntı
// parçalar (<0.12s — ffmpeg trim'de artefakta yol açabilir) komşusuna katılır.
function computeKeepSegments(cuts, duration) {
  const sorted = [...cuts].filter(c => c.end > c.start).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const c of sorted) {
    const last = merged[merged.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else merged.push({ ...c });
  }
  const keep = [];
  let cursor = 0;
  for (const c of merged) {
    if (c.start > cursor) keep.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < duration) keep.push({ start: cursor, end: duration });
  const MIN = 0.12;
  const cleaned = [];
  for (const k of keep) {
    if (k.end - k.start < MIN && cleaned.length) cleaned[cleaned.length - 1].end = k.end;
    else cleaned.push(k);
  }
  return cleaned.filter(k => k.end - k.start >= 0.02);
}

ipcMain.handle('smarttrim-apply', async (e, { file, duration, cuts, sfx, jcut }) => {
  smartTrimCancelled = false;
  if (!file || !fs.existsSync(file)) return { error: 'Dosya bulunamadı.' };
  // Savunmacı: analiz sırasında ölçülen süre yerine dosyayı yeniden ölçmeyi
  // dene — aradan başka bir dosya seçilmiş olsa bile tutarlılık bozulmasın
  const meta = await probeMedia(file);
  const dur = meta.duration || duration;
  if (!dur || dur <= 0) return { error: 'Video süresi geçersiz.' };

  const keep = computeKeepSegments(Array.isArray(cuts) ? cuts : [], dur);
  if (!keep.length) return { error: 'Tüm video kırpılamaz — en az bir aday işaretini kaldırın.' };
  if (keep.length > 200) return { error: `Çok fazla kesim noktası (${keep.length}) — sessizlik eşiğini yükseltip tekrar deneyin.` };

  const target = uniquePath(path.join(
    path.dirname(file),
    `${path.basename(file, path.extname(file))} [kırpıldı].mp4`
  ));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-smarttrim-out-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
  const send = (p) => { try { win.webContents.send('smarttrim-progress', p); } catch {} };

  const keptTotal = keep.reduce((s, k) => s + (k.end - k.start), 0);
  let speed = 0;
  const onLine = (line) => {
    const sp = line.match(/^speed=\s*([\d.]+)x/);
    if (sp) { speed = parseFloat(sp[1]); return; }
    const m = line.match(/^out_time=(\d+):(\d+):(\d+)/);
    if (m) {
      const t = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
      const pct = Math.min(99.9, (t / keptTotal) * 100);
      let eta = null;
      if (speed > 0) {
        const remain = Math.max(0, Math.round((keptTotal - t) / speed));
        eta = `${String(Math.floor(remain / 60)).padStart(2, '0')}:${String(remain % 60).padStart(2, '0')}`;
      }
      send({ stage: 'render', pct, eta });
    }
  };

  // Dosyasız, kare-hassas concat: her keep segmenti kendi trim/atrim'ini alır,
  // ardından tek concat düğümünde birleşir (mevcut watermark overlay zincirinde
  // de kanıtlanmış hwaccel+filter_complex kombinasyonu — bkz. format döngüsü).
  //
  // J-cut (Faz 16-B, deneysel): video ve ses zaman çizelgeleri ayrışır — her
  // birleşimde sonraki segmentin SESİ, görüntü geçişinden `lead` kadar önce
  // başlar (aEnd_j = end_j − lead, aStart_{j+1} = start_{j+1} − lead). Lead bir
  // segmentin sesinden çıkıp diğerine eklendiği için toplam süre ve A/V senkron
  // matematiksel olarak korunur. Komşu segmentlerden biri kısaysa (<1.2 sn) o
  // birleşimde lead=0 (segment erimesin).
  const JCUT_LEAD = 0.35;
  const useJcut = !!jcut && keep.length > 1;
  const aBounds = keep.map(k => ({ start: k.start, end: k.end }));
  if (useJcut) {
    for (let j = 0; j < keep.length - 1; j++) {
      const okLead = (keep[j].end - keep[j].start) >= 1.2 && (keep[j + 1].end - keep[j + 1].start) >= 1.2;
      const lead = okLead ? JCUT_LEAD : 0;
      aBounds[j].end = keep[j].end - lead;
      aBounds[j + 1].start = keep[j + 1].start - lead;
    }
  }
  const parts = [];
  const vLabels = [];
  const aLabels = [];
  keep.forEach((k, i) => {
    parts.push(`[0:v]trim=${k.start}:${k.end},setpts=PTS-STARTPTS[v${i}]`);
    parts.push(`[0:a]atrim=${aBounds[i].start}:${aBounds[i].end},asetpts=PTS-STARTPTS[a${i}]`);
    vLabels.push(`[v${i}]`);
    aLabels.push(`[a${i}]`);
  });
  let filter = `${parts.join(';')};${vLabels.join('')}concat=n=${keep.length}:v=1:a=0[outv];${aLabels.join('')}concat=n=${keep.length}:v=0:a=1[outa]`;
  let audioLabel = '[outa]';

  // Faz 16-A: geçiş SFX — her birleşim noktasına whoosh/pop bindirilir.
  // Efekt dosyası asar içinden okunamayacağı (ffmpeg dış süreç) için tmp'e
  // kopyalanır; girdi cwd=tmpDir üzerinden göreli 'sfx.wav' olarak verilir.
  const joins = [];
  {
    let acc = 0;
    for (let i = 0; i < keep.length - 1; i++) {
      acc += keep[i].end - keep[i].start;
      joins.push(acc);
    }
  }
  let sfxInput = [];
  if (sfx && ['whoosh', 'pop'].includes(sfx) && joins.length) {
    if (joins.length > 60) {
      win.webContents.send('log', `Geçiş sesi atlandı: ${joins.length} birleşim noktası çok fazla.`);
    } else {
      const src = path.join(__dirname, 'assets', 'sfx', `${sfx}.wav`);
      try {
        fs.copyFileSync(src, path.join(tmpDir, 'sfx.wav'));
        sfxInput = ['-i', 'sfx.wav'];
        const sfxParts = [`[1:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=${joins.length}${joins.map((_, i) => `[sf${i}]`).join('')}`];
        joins.forEach((t, i) => {
          sfxParts.push(`[sf${i}]adelay=${Math.round(t * 1000)}:all=1,volume=0.5[sd${i}]`);
        });
        filter += `;${sfxParts.join(';')};[outa]${joins.map((_, i) => `[sd${i}]`).join('')}amix=inputs=${joins.length + 1}:duration=first:normalize=0[outaMix]`;
        audioLabel = '[outaMix]';
      } catch {
        win.webContents.send('log', 'Geçiş sesi dosyası okunamadı, sessiz devam ediliyor.');
      }
    }
  }

  const buildArgs = (hwaccel, venc) => [
    '-y', ...hwaccel, '-i', file, ...sfxInput,
    '-filter_complex', filter, '-map', '[outv]', '-map', audioLabel,
    ...venc, '-c:a', 'aac', '-b:a', '192k',
    '-progress', 'pipe:1', '-nostats', target
  ];

  try {
    // runEncodeWithFallback'in GPU→CPU düşme mantığı, kendi süreç takibimizle
    // (runSmartTrimProc) tekrarlanır: paylaşılan currentProc'a bağlanırsa ana
    // kuyruğun Durdur'u bu render'ı da öldürür — bağımsızlık bozulur.
    const encoder = await getEncoder();
    let r = await runSmartTrimProc(FFMPEG, buildArgs(hwaccelArgs(encoder), videoEncodeArgs(encoder, 20)), onLine, tmpDir);
    if (!smartTrimCancelled && r.code !== 0 && encoder !== 'libx264') {
      win.webContents.send('log', `GPU kodlama (${encoder}) başarısız oldu, CPU ile devam ediliyor…`);
      r = await runSmartTrimProc(FFMPEG, buildArgs([], videoEncodeArgs('libx264', 20)), onLine, tmpDir);
    }
    if (smartTrimCancelled) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { cancelled: true }; }
    if (r.code !== 0) {
      cleanup();
      return { error: 'Kırpma başarısız:\n' + r.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
    }
    cleanup();
    return { ok: true, outFile: target, beforeDuration: dur, afterDuration: keptTotal };
  } catch (err) {
    try { fs.rmSync(target, { force: true }); } catch {}
    cleanup();
    return { error: err.message };
  }
});

// --- Faz 14: AI Altyapısı ve İlk Meyveler (Gemini) ---
// Dört araç (başlık/hashtag üretimi, semantik konu arama, hook bulucu, reklam
// dostu içerik taraması) tek bir transkript üzerinde çalışır. Gemini çağrıları
// burada (main) yapılır: renderer CSP'si (default-src 'self') dışa istek
// yasaklar; anahtar kullanıcının kendisinindir ve yalnızca settings.json'da
// yerel durur. İndirme/sıkıştırma/akıllı kırpma işlerinden bağımsız kendi
// süreç takibi + fetch iptali vardır (compress/smarttrim ile aynı desen).
const { createProviderClient, parseChain, eligible } = require('./provider-client');
const apiAttempts = [];
const providerClient = createProviderClient({ fetchImpl: (...args) => fetch(...args), onAttempt: attempt => {
  const record = { ...attempt, at: Date.now() }; apiAttempts.push(record);
  if (apiAttempts.length > 20) apiAttempts.shift();
  try { win.webContents.send('provider-attempt', record); } catch {}
} });
ipcMain.handle('provider-test', (e, { provider }) => { const field = {gemini:'geminiKey',eleven:'elevenKey',pexels:'pexelsKey'}[provider]; return providerClient.testConnection(provider, field ? loadSettings()[field] : ''); });
ipcMain.handle('provider-history', () => apiAttempts);
ipcMain.handle('provider-settings-save', (e, patch) => {
  try {
    const allowed = ['geminiKey', 'elevenKey', 'pexelsKey', 'geminiModelChain', 'geminiTtsChain'];
    const clean = {};
    for (const key of allowed) if (Object.hasOwn(patch, key)) clean[key] = String(patch[key] || '').trim();
    for (const [key, kind] of [['geminiModelChain', 'text'], ['geminiTtsChain', 'tts']]) if (Object.hasOwn(clean, key)) {
      const chain = parseChain(clean[key]);
      if (chain.some(name => !eligible(name, kind))) return { error: 'Metin ve seslendirme modellerini ayrı zincirlere yazın.' };
      clean[key] = chain.join('\n');
    }
    saveSettings(clean);
    if (['geminiKey', 'geminiModelChain', 'geminiTtsChain'].some(k => Object.hasOwn(clean, k))) apiAttempts.length = 0;
    return { ok: true, settings: settingsStore.publicSettings() };
  } catch { return { error: 'Anahtar kaydedilemedi. Güvenli depo erişimini ve ayar klasörü yazma iznini kontrol edin.' }; }
});

let aiProc = null;
let aiCancelled = false;
let aiAbort = null; // süren Gemini isteğinin iptali (AbortController)

function runAiProc(cmd, args, onLine, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv, cwd });
    aiProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (aiProc === proc) aiProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (aiProc === proc) aiProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('ai-cancel', () => {
  aiCancelled = true;
  if (aiProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(aiProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { aiProc.kill(); } catch {}
    }
  }
  if (aiAbort) { try { aiAbort.abort(); } catch {} }
});

function aiSend(p) { try { win.webContents.send('ai-progress', p); } catch {} }

// Every text tool uses the same model chain and independent cancellation owner.
async function geminiRequest(prompt, temperature, setAbort, isCancelled) {
  const settings = loadSettings();
  return providerClient.generate({ key: (settings.geminiKey || '').trim(), chain: settings.geminiModelChain, setAbort, isCancelled,
    body: model => ({ contents: [{ parts: [{ text: prompt }] }], generationConfig: {
      responseMimeType: 'application/json', ...(model.startsWith('gemini-2.') ? { temperature } : {})
    } })
  });
}

// AI araçları akışının sarmalayıcısı (aiAbort/aiCancelled ile)
function geminiGenerate(prompt, temperature) {
  return geminiRequest(prompt, temperature, (c) => { aiAbort = c; }, () => aiCancelled);
}

// Read-only discovery validates credentials independently of an individual model.
ipcMain.handle('ai-test-key', (e, key) => providerClient.testConnection('gemini', key));

ipcMain.handle('open-gemini-key-page', () => shell.openExternal('https://aistudio.google.com/apikey'));
ipcMain.handle('open-pexels-key-page', () => shell.openExternal('https://www.pexels.com/api/'));

// SRT içeriğini {start, end, text} segment dizisine çevirir. YouTube otomatik
// (ASR) altyazılarında birebir yinelenen bloklar tek segmentte birleştirilir.
function parseSrtSegments(content) {
  const toS = (h, m, s, ms) => (+h) * 3600 + (+m) * 60 + (+s) + (+ms) / 1000;
  const segs = [];
  for (const block of String(content || '').split(/\r?\n\r?\n/)) {
    const m = block.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
    if (!m) continue;
    const lines = block.split(/\r?\n/);
    const text = lines.slice(lines.findIndex(l => l.includes('-->')) + 1)
      .join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const start = toS(m[1], m[2], m[3], m[4]);
    const end = toS(m[5], m[6], m[7], m[8]);
    const last = segs[segs.length - 1];
    if (last && text === last.text) { last.end = Math.max(last.end, +end.toFixed(2)); continue; }
    segs.push({ start: +start.toFixed(2), end: +end.toFixed(2), text });
  }
  return segs;
}

// AI araçları için kullanılabilir yerel medya: yerel dosya > önbellekteki tam
// video > daha önce indirilmiş yalnız-ses (_ai_audio) dosyası
function findAiMedia(videoId, localFile) {
  if (localFile && fs.existsSync(localFile)) return localFile;
  const hit = findCachedMedia(videoId);
  if (hit) return hit;
  if (!videoId) return null;
  try {
    const dir = cacheDirPath();
    const f = fs.readdirSync(dir).find(n => n.startsWith(`${videoId}_ai_audio`));
    return f ? path.join(dir, f) : null;
  } catch {
    return null;
  }
}

// Yerel medyayı Whisper ile segmentlere çevirir: 16k mono WAV çıkarımı +
// subtitle.py + SRT parse. runner/sendStage/isCancelled parametreli — AI
// araçları (runAiProc/ai-progress) ve Moodlar (runMoodProc/mood-progress)
// kendi bağımsız takipleriyle aynı gövdeyi paylaşır.
async function whisperSegments(media, model, tmpDir, runner, sendStage, isCancelled) {
  sendStage({ stage: 'audio' });
  const wav = path.join(tmpDir, 'aud.wav');
  const ex = await runner(FFMPEG, ['-y', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], () => {});
  if (isCancelled()) return { cancelled: true };
  if (ex.code !== 0 || !fs.existsSync(wav)) return { error: 'Ses çıkarılamadı.' };

  sendStage({ stage: 'model' });
  const modelDir = path.join(app.getPath('userData'), 'whisper-models');
  fs.mkdirSync(modelDir, { recursive: true });
  const outSrt = path.join(tmpDir, 'ai.srt');
  const outWords = path.join(tmpDir, 'ai-words.json');
  const pythonCmd = resolvePython();
  let errLine = '';
  const tr = await runner(pythonCmd, [
    path.join(__dirname, 'subtitle.py'), wav,
    '--out', outSrt, '--words-out', outWords, '--model', model, '--model-dir', modelDir
  ], (line) => {
    const m = line.match(/^PROGRESS (\d+)/);
    if (m) { sendStage({ stage: 'transcribe', pct: +m[1] }); return; }
    if (line.startsWith('STATUS model')) sendStage({ stage: 'model' });
    else if (line.startsWith('STATUS transcribe')) sendStage({ stage: 'transcribe', pct: 0 });
    else if (line.startsWith('ERROR ')) errLine = line.slice(6).trim();
  });
  if (isCancelled()) return { cancelled: true };
  if (tr.code !== 0 || !fs.existsSync(outSrt)) {
    let msg = errLine;
    if (!msg) {
      if (/ENOENT/.test(tr.stderr)) msg = 'Python bulunamadı. Transkript için Python 3 kurulu olmalı.';
      else msg = tr.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join('\n') || 'Bilinmeyen hata.';
    }
    return { error: 'Transkript başarısız: ' + msg };
  }
  return { segments: parseSrtSegments(fs.readFileSync(outSrt, 'utf8')), words: fs.existsSync(outWords) ? JSON.parse(fs.readFileSync(outWords, 'utf8')).words || [] : [] };
}

// Transkript edinimi — AI Araçları (ai-transcript) ve Moodlar (mood-plan) ortak
// gövdesi. YouTube altyazısı varsa onu indirir (saniyeler sürer, anahtar
// gerektirmez); yoksa sesi (gerekirse tam videoyu indirmeden yalnız-ses
// indirmesiyle) Whisper'a verir. Sonuç id+kaynak anahtarıyla önbelleğe yazılır
// ve iki ekran arasında paylaşılır; _ai_ dosyaları pruneCache'ten muaftır.
async function ensureTranscript(opts, runner, sendStage, isCancelled) {
  const id = opts.videoId;
  if (!id) return { error: 'Önce bir video yükleyin.' };
  const cacheDir = cacheDirPath();
  fs.mkdirSync(cacheDir, { recursive: true });
  const shared = TranscriptStore.get(cacheDir, opts);
  if (shared) return { ...shared, ok: true, cachedHit: true };
  let isYt = opts.source === 'youtube';
  const model = opts.model || 'small';
  const ytCached = isYt
    ? path.join(cacheDir, `${id}_ai_transcript_yt_${opts.lang}${opts.auto ? '.auto' : ''}.json`)
    : null;
  const whisperCached = path.join(cacheDir, `${id}_ai_transcript_${model}.json`);
  // YouTube istendiğinde daha önce üretilmiş bir Whisper transkripti de kabul
  // edilir (aynı videonun metni — yeniden üretim gereksiz yük olur)
  for (const c of [ytCached, whisperCached].filter(Boolean)) {
    if (!opts.localFile && fs.existsSync(c)) {
      try { const legacy = JSON.parse(fs.readFileSync(c, 'utf8')); TranscriptStore.put(cacheDir, { ...opts, source: legacy.source }, legacy); return { ok: true, cachedHit: true, ...legacy }; } catch {}
    }
  }

  const url = opts.url || `https://www.youtube.com/watch?v=${id}`;
  let tmpDir = null;
  const cleanup = () => { if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} } };

  try {
    let segments;
    let doc;
    if (isYt) {
      // Hızlı yol: istenen dil + alternatif varyantlar (ör. tr-orig ↔ tr).
      // Otomatik altyazı uçları geçici hata verebildiği için toplam iki tur
      // denenir; hepsi başarısız olursa gerçek neden saklanıp Whisper'a düşülür
      // (akış çıkmaza girmez; aşama etiketleri geçişi kullanıcıya gösterir).
      sendStage({ stage: 'subdl' });
      const langs = [opts.lang, ...(Array.isArray(opts.altLangs) ? opts.altLangs : [])]
        .filter((l, i, a) => l && a.indexOf(l) === i);
      let sub = null;
      let lastErr = '';
      for (let round = 0; round < 2 && !(sub && sub.path); round++) {
        for (const lang of langs) {
          sub = await fetchSubtitle(url, id, lang, opts.auto, runner);
          if (isCancelled()) return { cancelled: true };
          if (sub.path) break;
          lastErr = sub.error || lastErr;
        }
      }
      if (sub && sub.path) {
        segments = parseSrtSegments(fs.readFileSync(sub.path, 'utf8'));
        doc = { source: 'youtube', lang: opts.lang, auto: !!opts.auto, segments };
      } else {
        // Whisper'a düşülür (aşağıdaki !doc bloğu); neden teşhis için loglanır
        // ve F12 konsoluna da düşer
        reportFatal('[transcript] YouTube altyazısı alınamadı, Whisper\'a geçiliyor:', lastErr);
      }
    }
    if (!doc) {
      // 1) Medya: yerel dosya / önbellekteki video / yalnız-ses indirmesi
      let media = findAiMedia(id, opts.localFile);
      if (!media) {
        sendStage({ stage: 'download', pct: 0 });
        const outBase = path.join(cacheDir, `${id}_ai_audio`);
        const dl = await runner(YTDLP, [
          '--no-playlist', '--newline', '--progress', '--no-warnings',
          '-f', 'bestaudio[ext=m4a]/bestaudio',
          '--ffmpeg-location', FFMPEG, '-o', `${outBase}.%(ext)s`, url
        ], (line) => {
          const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
          if (m) sendStage({ stage: 'download', pct: parseFloat(m[1]) });
        });
        if (isCancelled()) return { cancelled: true };
        if (dl.code !== 0) return { error: extractError(dl.stderr) };
        media = findAiMedia(id, null);
        if (!media) return { error: 'Ses indirildi ama dosya bulunamadı.' };
      }

      // 2) Whisper: WAV çıkarımı + çözümleme (paylaşılan yardımcı)
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-ai-'));
      const w = await whisperSegments(media, model, tmpDir, runner, sendStage, isCancelled);
      if (w.cancelled || w.error) return w;
      segments = w.segments;
      doc = { source: 'whisper', model, segments, words: w.words };
    }
    if (!segments.length) return { error: 'Bu videoda kullanılabilir konuşma/altyazı metni bulunamadı.' };
    // Üretilen kaynağa göre doğru önbellek anahtarına yaz (yt yolu Whisper'a
    // düşmüşse whisper anahtarı kullanılır)
    const cacheTo = doc.source === 'youtube' ? ytCached : whisperCached;
    try { fs.writeFileSync(cacheTo, JSON.stringify(doc), 'utf8'); } catch {}
    try { TranscriptStore.put(cacheDir, { ...opts, source: doc.source }, doc); } catch {}
    return { ok: true, ...doc };
  } catch (err) {
    return { error: err.message };
  } finally {
    cleanup();
  }
}

ipcMain.handle('ai-transcript', async (e, opts) => {
  aiCancelled = false;
  return ensureTranscript(opts, runAiProc, aiSend, () => aiCancelled);
});

// Segmentleri "[başlangıç-bitiş] metin" satırlarına çevirir; istenirse aralık
// filtresi ve segment başına enerji etiketi eklenir. Aşırı uzun transkriptler
// kabaca kırpılır (Gemini bağlamı geniş ama sınırsız değil).
const AI_MAX_CHARS = 250000;

function aiTranscriptBlock(segments, range, energyLabels) {
  const list = Array.isArray(segments) ? segments : [];
  let idxs = list.map((s, i) => i);
  if (range) idxs = idxs.filter(i => list[i].end > range.start && list[i].start < range.end);
  const lines = idxs.map(i => {
    const s = list[i];
    const en = energyLabels && energyLabels[i] ? ` (enerji: ${energyLabels[i]})` : '';
    return `[${(+s.start).toFixed(1)}-${(+s.end).toFixed(1)}]${en} ${s.text}`;
  });
  let text = lines.join('\n');
  let truncated = false;
  if (text.length > AI_MAX_CHARS) { text = text.slice(0, AI_MAX_CHARS); truncated = true; }
  return { count: idxs.length, text, truncated };
}

// Başlık/açıklama/hashtag üretici (kesim aralığı verilirse yalnız o aralık)
ipcMain.handle('ai-titles', async (e, { segments, videoTitle, range }) => {
  aiCancelled = false;
  const t = aiTranscriptBlock(segments, range || null);
  if (!t.count) return { error: 'Seçili aralıkta transkript metni yok.' };
  aiSend({ stage: 'think' });
  const prompt = [
    'Sen YouTube Shorts için çalışan usta bir içerik editörüsün. Aşağıda bir video',
    'klibinin transkripti var. Çıktıyı TÜRKÇE üret.',
    '',
    'İstenenler:',
    '- "titles": 3 vurucu Shorts başlığı (her biri en fazla 60 karakter; merak uyandıran ama yanıltıcı/tıklama tuzağı olmayan)',
    '- "caption": 1-2 cümlelik açıklama + izleyiciyi yoruma/etkileşime çağıran kısa bir soru',
    '- "hashtags": 8-12 hashtag (# ile; Türkçe ağırlıklı, konuya uygunsa birkaç İngilizce)',
    '',
    'Yalnızca şu JSON şemasıyla yanıt ver: {"titles":["...","...","..."],"caption":"...","hashtags":["#..."]}',
    '',
    videoTitle ? `Videonun özgün başlığı: ${videoTitle}` : '',
    'Transkript:',
    t.text
  ].filter(Boolean).join('\n');
  const r = await geminiGenerate(prompt, 0.7);
  if (r.error || r.cancelled) return r;
  const d = r.data || {};
  if (!Array.isArray(d.titles) || !d.titles.length) return { error: 'AI yanıtı beklenen biçimde değil, tekrar deneyin.' };
  return {
    ok: true,
    titles: d.titles.slice(0, 5).map(String),
    caption: String(d.caption || ''),
    hashtags: Array.isArray(d.hashtags) ? d.hashtags.map(String) : []
  };
});

// Semantik konu arama: "X'ten bahsettiği yerleri bul" → eşleşen zaman aralıkları
ipcMain.handle('ai-search', async (e, { segments, query }) => {
  aiCancelled = false;
  query = String(query || '').trim();
  if (!query) return { error: 'Aranacak bir konu yazın.' };
  const t = aiTranscriptBlock(segments, null);
  if (!t.count) return { error: 'Transkript boş.' };
  aiSend({ stage: 'think' });
  const prompt = [
    'Görev: aşağıdaki video transkriptinde, kullanıcının aradığı konudan gerçekten',
    'bahsedilen bölümleri bulmak. Satırlar "[başlangıç-bitiş] metin" biçiminde,',
    'zamanlar saniye cinsindendir. Yanıt dili TÜRKÇE.',
    '',
    `Kullanıcının aradığı: "${query}"`,
    '',
    'Kurallar:',
    '- Bitişik satırlar aynı konuyu sürdürüyorsa TEK bölümde birleştir (start=ilk satırın başlangıcı, end=son satırın bitişi).',
    '- Yalnızca gerçekten ilgili bölümleri döndür; zayıf/uzak çağrışımları alma.',
    '- Hiç eşleşme yoksa boş dizi döndür.',
    '- En fazla 10 sonuç.',
    '',
    'Yalnızca şu JSON şemasıyla yanıt ver:',
    '{"matches":[{"start":sayı,"end":sayı,"quote":"ilgili kısa alıntı","reason":"bir cümlelik gerekçe"}]}',
    '',
    'Transkript:',
    t.text
  ].join('\n');
  const r = await geminiGenerate(prompt, 0.2);
  if (r.error || r.cancelled) return r;
  const d = r.data || {};
  const matches = (Array.isArray(d.matches) ? d.matches : [])
    .filter(m => isFinite(+m.start) && isFinite(+m.end) && +m.end > +m.start)
    .map(m => ({ start: +m.start, end: +m.end, quote: String(m.quote || ''), reason: String(m.reason || '') }))
    .sort((a, b) => a.start - b.start)
    .slice(0, 10);
  return { ok: true, matches, truncated: t.truncated };
});

// Ses enerjisi profili: saniye başına ortalama RMS (dB). astats her saniyelik
// pencere (asetnsamples=16000 @ 16 kHz mono) için seviyeyi metadata olarak
// stdout'a yazar; -inf (mutlak sessizlik) -90 dB'ye sabitlenir.
async function computeEnergyProfile(file) {
  const vals = [];
  let lastT = 0;
  const r = await runAiProc(FFMPEG, [
    '-i', file, '-vn', '-ac', '1', '-ar', '16000',
    '-af', 'asetnsamples=16000,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-',
    '-f', 'null', '-'
  ], (line) => {
    const tm = line.match(/pts_time:([\d.]+)/);
    if (tm) { lastT = parseFloat(tm[1]); return; }
    const vm = line.match(/RMS_level=(-?[\d.]+|-?inf|nan)/i);
    if (vm) {
      const v = parseFloat(vm[1]);
      vals.push({ t: lastT, db: isFinite(v) ? v : -90 });
    }
  });
  return (r.code === 0 && vals.length) ? vals : null;
}

// Her segmentin ortalama dB'sini videonun kendi dağılımına göre üç kademeye
// ayırır — mutlak eşik yerine görece eşik: kısık kayıtlı videolarda da çalışır.
function energyLabelsFor(segments, prof) {
  const avgs = segments.map(s => {
    const inSeg = prof.filter(p => p.t >= s.start && p.t < Math.max(s.start + 1, s.end));
    if (!inSeg.length) return null;
    return inSeg.reduce((a, b) => a + b.db, 0) / inSeg.length;
  });
  const valid = avgs.filter(a => a !== null).slice().sort((a, b) => a - b);
  if (valid.length < 6) return segments.map(() => null); // anlamlı dağılım için çok az örnek
  const lo = valid[Math.floor(valid.length / 3)];
  const hi = valid[Math.floor((valid.length * 2) / 3)];
  return avgs.map(a => a === null ? null : (a <= lo ? 'düşük' : a >= hi ? 'yüksek' : 'orta'));
}

// AI Hook Finder: viral potansiyelli anları transkript + ses enerjisiyle puanlar.
// Yerel medya yoksa (YouTube + yalnız altyazı yolu) enerji atlanır, yalnız
// transkriptle devam edilir — sonuç yine üretilir, renderer'da not gösterilir.
ipcMain.handle('ai-hooks', async (e, { segments, videoId, localFile }) => {
  aiCancelled = false;
  if (!Array.isArray(segments) || !segments.length) return { error: 'Transkript boş.' };

  let energyLabels = null;
  const media = findAiMedia(videoId, localFile);
  if (media) {
    aiSend({ stage: 'energy' });
    const prof = await computeEnergyProfile(media);
    if (aiCancelled) return { cancelled: true };
    if (prof) energyLabels = energyLabelsFor(segments, prof);
  }

  const t = aiTranscriptBlock(segments, null, energyLabels);
  aiSend({ stage: 'think' });
  const prompt = [
    'Sen viral kısa video (Shorts/Reels/TikTok) uzmanısın. Aşağıdaki transkriptte',
    'izleyiciyi İLK SANİYEDE yakalayacak "hook" anlarını bul. Satırlar',
    '"[başlangıç-bitiş] (enerji: …) metin" biçiminde; enerji etiketi o anın ses',
    'yoğunluğunu gösterir (yüksek enerji genelde vurgulu/duygusal anlardır).',
    'Yanıt dili TÜRKÇE.',
    '',
    'Kurallar:',
    '- Her hook 15-60 saniyelik, kendi başına anlamlı bir kesit olmalı (start/end\'i buna göre genişlet).',
    '- Değerlendir: merak uyandırma, duygusal/komik yoğunluk, şaşırtıcı ifade, ses enerjisi.',
    '- "score" 0-100 arası viral potansiyel puanı; en iyi en fazla 5 anı döndür, puana göre sırala.',
    '- "title" o kesit için 3-6 kelimelik etiket; "reason" bir cümlelik gerekçe.',
    '',
    'Yalnızca şu JSON şemasıyla yanıt ver:',
    '{"hooks":[{"start":sayı,"end":sayı,"score":sayı,"title":"...","reason":"..."}]}',
    '',
    'Transkript:',
    t.text
  ].join('\n');
  const r = await geminiGenerate(prompt, 0.4);
  if (r.error || r.cancelled) return r;
  const d = r.data || {};
  const hooks = (Array.isArray(d.hooks) ? d.hooks : [])
    .filter(h => isFinite(+h.start) && isFinite(+h.end) && +h.end > +h.start)
    .map(h => ({
      start: +h.start,
      end: +h.end,
      score: Math.max(0, Math.min(100, Math.round(+h.score || 0))),
      title: String(h.title || ''),
      reason: String(h.reason || '')
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  return { ok: true, hooks, energyUsed: !!energyLabels };
});

// Reklam dostu içerik taraması. Not: Content ID / telif taraması teknik olarak
// yapılamaz (YouTube'un parmak izi veritabanına dış erişim yok); bu araç yalnız
// transkript içeriğini reklamveren yönergelerine göre değerlendirir.
ipcMain.handle('ai-adcheck', async (e, { segments, range }) => {
  aiCancelled = false;
  const t = aiTranscriptBlock(segments, range || null);
  if (!t.count) return { error: 'Seçili aralıkta transkript metni yok.' };
  aiSend({ stage: 'think' });
  const prompt = [
    'YouTube\'un "reklamveren dostu içerik" yönergelerine göre aşağıdaki video',
    'transkriptini tara. Aranan sorunlar: küfür/argo, şiddet ve ağır betimlemeler,',
    'yetişkin/cinsel içerik, uyuşturucu/alkol/sigara övgüsü, nefret söylemi/aşağılama,',
    'hassas güncel olaylar, tehlikeli davranışlar. Yanıt dili TÜRKÇE.',
    '',
    'Kurallar:',
    '- Her bulgu için transkriptteki zaman aralığını ve kısa alıntıyı ver.',
    '- "severity": "düşük" (tek/hafif küfür, ima) | "orta" (tekrarlı küfür, tartışmalı konu) | "yüksek" (ağır küfür, açık şiddet/cinsellik, nefret söylemi).',
    '- "verdict": "uygun" (bulgu yok/önemsiz) | "sınırlı" (sınırlı reklam riski) | "riskli" (reklam kapatılma riski yüksek).',
    '- "summary": 1-2 cümlelik genel değerlendirme.',
    '- Bulgu yoksa "findings" boş dizi olsun.',
    '',
    'Yalnızca şu JSON şemasıyla yanıt ver:',
    '{"verdict":"uygun|sınırlı|riskli","summary":"...","findings":[{"start":sayı,"end":sayı,"quote":"...","category":"...","severity":"düşük|orta|yüksek"}]}',
    '',
    'Transkript:',
    t.text
  ].join('\n');
  const r = await geminiGenerate(prompt, 0.2);
  if (r.error || r.cancelled) return r;
  const d = r.data || {};
  const verdict = ['uygun', 'sınırlı', 'riskli'].includes(d.verdict) ? d.verdict : 'sınırlı';
  const findings = (Array.isArray(d.findings) ? d.findings : [])
    .filter(f => isFinite(+f.start) && isFinite(+f.end))
    .map(f => ({
      start: +f.start,
      end: +f.end,
      quote: String(f.quote || ''),
      category: String(f.category || ''),
      severity: ['düşük', 'orta', 'yüksek'].includes(f.severity) ? f.severity : 'orta'
    }))
    .sort((a, b) => a.start - b.start)
    .slice(0, 30);
  return { ok: true, verdict, summary: String(d.summary || ''), findings };
});

// --- Faz 15: Moodlar & AI Director ---
// Bir bölüm dosyasından seçilen mood'da (~1 dk) anlatıcılı kısa kurgu üretir:
// Whisper diyalog haritası (Faz 14 transkript önbelleğini paylaşır) → Gemini'den
// sahne+anlatım planı → ElevenLabs TTS → montaj robotu. Montaj, Faz 13'ün
// kanıtlı trim/atrim/concat zinciri üzerine kurulur; anlatım çalarken özgün ses
// volume enable='between(...)' ile kısılır (ducking), anlatımlar adelay+amix ile
// bindirilir. Diğer işlerden bağımsız kendi süreç/iptal takibi vardır.
let moodProc = null;
let moodCancelled = false;
let moodAbort = null; // süren Gemini/TTS isteğinin iptali

function runMoodProc(cmd, args, onLine, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv, cwd });
    moodProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (moodProc === proc) moodProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (moodProc === proc) moodProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('mood-cancel', () => {
  moodCancelled = true;
  if (moodProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(moodProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { moodProc.kill(); } catch {}
    }
  }
  if (moodAbort) { try { moodAbort.abort(); } catch {} }
});

function moodSend(p) { try { win.webContents.send('mood-progress', p); } catch {} }

// Mood tanımları: prompt'a giden anlatıcı tonu tarifleri
const MOODS = {
  komedi: 'komedi — esprili, hafif alaycı, enerjik bir anlatıcı tonu; komik ve absürt anlar öne çıkar',
  dram: 'dram — ağır, duygulu, düşündüren bir anlatıcı tonu; çatışma ve yüzleşme anları öne çıkar',
  gerilim: 'gerilim — tedirgin edici, merak kamçılayan bir anlatıcı tonu; belirsizlik ve tehdit anları öne çıkar',
  duygusal: 'duygusal — sıcak, dokunaklı, samimi bir anlatıcı tonu; bağ kuran ve hüzünlü anlar öne çıkar',
  ozet: 'özet — tarafsız, akıcı bir "önceki bölümlerde" tonu; olay örgüsünü taşıyan kilit anlar öne çıkar'
};

const ELEVEN_BASE = 'https://api.elevenlabs.io/v1';

function elevenErrorMessage(status, body) {
  const raw = String(body || '');
  if (status === 403) return 'ElevenLabs anahtarının bu işlem için izni yok. Ses listesi ve ses üretimi izinlerini kontrol edin.';
  if (status === 401) return 'ElevenLabs anahtarı geçersiz veya reddedildi. Ayarlar ekranından kontrol edin.';
  if (status === 429) return 'ElevenLabs istek sınırına takıldı. Biraz bekleyip tekrar deneyin.';
  if (status === 402 || /quota_exceeded|insufficient.*credit/i.test(raw)) return 'ElevenLabs karakter kotası doldu — hesabınızı kontrol edin.';
  if (status >= 500) return 'ElevenLabs hizmeti şu an yanıt veremiyor. Birkaç dakika sonra tekrar deneyin.';
  return `ElevenLabs isteği başarısız (${status}).`;
}

// Kullanılabilir sesler (Moodlar ekranındaki seçici için)
ipcMain.handle('mood-voices', async () => {
  const key = (loadSettings().elevenKey || '').trim();
  if (!key) return { error: 'ElevenLabs anahtarı girilmemiş. Ayarlar ekranından ekleyin.' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 15000);
  try {
    const res = await fetch(`${ELEVEN_BASE}/voices`, { headers: { 'xi-api-key': key }, signal: ctrl.signal });
    if (!res.ok) return { error: elevenErrorMessage(res.status, await res.text().catch(() => '')) };
    const j = await res.json();
    const voices = (j.voices || []).map(v => ({ id: v.voice_id, name: v.name })).filter(v => v.id && v.name).slice(0, 50);
    if (!voices.length) return { error: 'Hesapta kullanılabilir ses bulunamadı.' };
    return { ok: true, voices };
  } catch (err) {
    return { error: err && err.name === 'AbortError' ? 'Ses listesi zaman aşımına uğradı.' : 'ElevenLabs bağlantısı kurulamadı: ' + err.message };
  } finally {
    clearTimeout(timer);
  }
});

// Tek anlatım metnini MP3'e çevirir (eleven_multilingual_v2 Türkçeyi destekler)
async function elevenTts(text, voiceId, outFile) {
  const key = (loadSettings().elevenKey || '').trim();
  if (!key) return { error: 'ElevenLabs anahtarı girilmemiş. Ayarlar ekranından ekleyin (seslendirme için gerekli).' };
  const ctrl = new AbortController();
  moodAbort = ctrl;
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 60000);
  try {
    const res = await fetch(`${ELEVEN_BASE}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2' }),
      signal: ctrl.signal
    });
    if (!res.ok) return { error: elevenErrorMessage(res.status, await res.text().catch(() => '')) };
    fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
    return { ok: true };
  } catch (err) {
    if (moodCancelled) return { cancelled: true };
    if (err && err.name === 'AbortError') return { error: 'Seslendirme isteği zaman aşımına uğradı.' };
    return { error: 'ElevenLabs bağlantısı kurulamadı: ' + (err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
    moodAbort = null;
  }
}

// Google TTS — Gemini TTS modeli üzerinden (kullanıcının MEVCUT Gemini
// anahtarıyla çalışır; ayrı Google Cloud hesabı/anahtarı gerekmez — saha
// geri bildirimi: herkesin ElevenLabs üyeliği yok). Yanıt ham PCM döner
// (audio/L16), ffmpeg ile MP3'e çevrilir ki montaj boru hattı (süre ölçümü,
// adelay/amix) ElevenLabs çıktısıyla birebir aynı kalsın.

async function geminiTts(text, voiceName, outFile, tmpDir) {
  const key = (loadSettings().geminiKey || '').trim();
  if (!key) return { error: 'Gemini API anahtarı girilmemiş — Google seslendirmesi için gerekli. Ayarlar ekranından ekleyin.' };
  try {
    const result = await providerClient.generate({ key, chain: loadSettings().geminiTtsChain, kind: 'tts',
      setAbort: ctrl => { moodAbort = ctrl; }, isCancelled: () => moodCancelled,
      body: { contents: [{ parts: [{ text }] }], generationConfig: {
        responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceName || 'Kore' } } }
      } }
    });
    if (result.error || result.cancelled) return result;
    const audio = { inlineData: result.audio };
    const rate = (String(audio.inlineData.mimeType || '').match(/rate=(\d+)/) || [])[1] || '24000';
    const mime = String(audio.inlineData.mimeType || '').toLowerCase();
    const raw = /audio\/(l16|pcm)/.test(mime);
    if (!raw && !/audio\/(wav|x-wav|mpeg|mp3|ogg|flac)/.test(mime)) return { error: 'Google TTS desteklenmeyen bir ses biçimi döndürdü.' };
    const pcm = path.join(tmpDir, `gtts-${Date.now()}.${raw ? 'pcm' : 'audio'}`);
    fs.writeFileSync(pcm, Buffer.from(audio.inlineData.data, 'base64'));
    const cv = await runMoodProc(FFMPEG, ['-y', ...(raw ? ['-f', 's16le', '-ar', rate, '-ac', '1'] : []), '-i', pcm, '-c:a', 'libmp3lame', '-q:a', '2', outFile], () => {});
    try { fs.rmSync(pcm, { force: true }); } catch {}
    if (moodCancelled) return { cancelled: true };
    if (cv.code !== 0 || !fs.existsSync(outFile)) return { error: 'Google TTS sesi dönüştürülemedi.' };
    return { ok: true };
  } catch (err) {
    if (moodCancelled) return { cancelled: true };
    if (err && err.name === 'AbortError') return { error: 'Google TTS isteği zaman aşımına uğradı.' };
    return { error: 'Google TTS bağlantısı kurulamadı: ' + (err && err.message ? err.message : err) };
  } finally {
    moodAbort = null;
  }
}

// Sağlayıcıya göre TTS dağıtımı (gemini varsayılan — anahtar zaten planda gerekli)
function moodTts(provider, text, voiceId, outFile, tmpDir) {
  return provider === 'eleven'
    ? elevenTts(text, voiceId, outFile)
    : geminiTts(text, voiceId, outFile, tmpDir);
}

// Hassas süre (ondalıklı saniye) — anlatım ofset/ducking hesapları kare
// hassasiyeti ister; probeMedia'nın tam-saniye değeri yetmez.
function probeDurationPrecise(file) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', file], { windowsHide: true, env: procEnv });
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d.toString('utf8'); });
    proc.on('close', () => {
      const m = buf.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/);
      resolve(m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 100 : 0);
    });
    proc.on('error', () => resolve(0));
  });
}

// Kurgu planı: transkript (YouTube altyazısı hızlı yolu ya da Whisper — AI
// Araçları ile paylaşılan ensureTranscript/önbellek) → Gemini → doğrulanmış
// sahne listesi. Plan kullanıcıya gösterilir; montaj ayrı adımda (mood-render).
ipcMain.handle('mood-plan', async (e, { file, url, videoId, duration, mood, targetSec, model, source, lang, auto, altLangs }) => {
  moodCancelled = false;
  const moodDesc = MOODS[mood];
  if (!moodDesc) return { error: 'Geçersiz mood seçimi.' };

  // Sahne kelepçesi için kaynak süresi: yerel dosyada ölçülür; YouTube
  // kaynağında (dosya henüz inmemiş olabilir) renderer'ın bildirdiği süre esastır
  let srcDur = 0;
  if (file && fs.existsSync(file)) {
    const meta = await probeMedia(file);
    if (!meta.duration || !meta.w) return { error: 'Video bilgisi okunamadı — dosya bozuk veya desteklenmiyor olabilir.' };
    srcDur = meta.duration;
  } else {
    srcDur = +duration || 0;
    if (!srcDur || !videoId) return { error: 'Dosya bulunamadı.' };
  }

  try {
    // 1) Transkript: YouTube altyazısı varsa saniyeler içinde (Whisper'a hiç
    //    girilmez — kullanıcı geri bildirimi: gereksiz sistem yükü oluşmasın)
    const tr = await ensureTranscript({
      videoId,
      url,
      localFile: file || null,
      source: source === 'youtube' ? 'youtube' : 'whisper',
      lang,
      auto,
      altLangs,
      model: model || 'small'
    }, runMoodProc, moodSend, () => moodCancelled);
    if (tr.cancelled || tr.error) return tr;
    const segments = tr.segments || [];
    if (!segments.length) return { error: 'Bu videoda kullanılabilir konuşma bulunamadı.' };
    const meta = { duration: srcDur };

    // 2) Gemini kurgu planı
    moodSend({ stage: 'plan' });
    const t = aiTranscriptBlock(segments, null);
    const target = Math.max(30, Math.min(120, +targetSec || 60));
    const prompt = [
      'Sen usta bir dizi editörü ve anlatıcı senaristisin. Aşağıda bir bölümün zaman',
      'damgalı transkripti var ("[başlangıç-bitiş] metin", saniye cinsinden).',
      `Görev: bu bölümden şu havada bir kısa kurgu çıkarmak → ${moodDesc}.`,
      `Hedef süre: yaklaşık ${target} saniye (±%20). Yanıt dili TÜRKÇE.`,
      '',
      'Kurallar:',
      '- 3-6 sahne seç; her sahne kaynaktan kesintisiz bir aralıktır (start/end transkript zamanları).',
      '- YALNIZCA güçlü, kendi başına anlaşılır diyalogların olduğu sahneleri seç; sessiz/zayıf anları alma.',
      '- Sahneler kronolojik sırada olmalı ve birbiriyle örtüşmemeli.',
      '- Sahne sınırlarını cümle ortasında kesme: aralığı satır sınırlarına oturt.',
      '- "narration": o sahnenin başında okunacak 1 cümlelik anlatıcı metni (hikayeyi bağlar, seçilen tonda; spoiler dozunda). Her sahnede gerekmiyorsa null bırak; toplam 2-4 anlatım olsun, ilk sahnede mutlaka olsun.',
      '- "title": kurgunun 3-5 kelimelik adı.',
      '',
      'Yalnızca şu JSON şemasıyla yanıt ver:',
      '{"title":"...","scenes":[{"start":sayı,"end":sayı,"narration":"... ya da null"}]}',
      '',
      'Transkript:',
      t.text
    ].join('\n');
    const r = await geminiRequest(prompt, 0.6, (c) => { moodAbort = c; }, () => moodCancelled);
    if (r.error || r.cancelled) return r;
    const d = r.data || {};

    // 3) Doğrulama/kırpma: sayısal, süre sınırları içinde, kronolojik, örtüşmesiz
    let scenes = (Array.isArray(d.scenes) ? d.scenes : [])
      .filter(s => isFinite(+s.start) && isFinite(+s.end) && +s.end > +s.start)
      .map(s => ({
        start: Math.max(0, +(+s.start).toFixed(2)),
        end: Math.min(meta.duration, +(+s.end).toFixed(2)),
        narration: (s.narration && String(s.narration).trim()) ? String(s.narration).trim().slice(0, 400) : null
      }))
      .sort((a, b) => a.start - b.start)
      .slice(0, 8);
    for (let i = 1; i < scenes.length; i++) {
      if (scenes[i].start < scenes[i - 1].end) scenes[i].start = scenes[i - 1].end;
    }
    scenes = scenes.filter(s => s.end - s.start >= 1.5);
    if (!scenes.length) return { error: 'Kurgu planı üretilemedi — farklı bir mood veya süre deneyin.' };
    const totalSec = scenes.reduce((s, x) => s + (x.end - x.start), 0);
    return { ok: true, title: String(d.title || ''), scenes, totalSec, transSource: tr.source };
  } catch (err) {
    return { error: err.message };
  }
});

// Montaj filter_complex grafiğini kurar (saf fonksiyon — testte doğrudan sınanır).
// Girdi 0 = kaynak video; 1..N = anlatım sesleri (narrItems sırası girdi sırasıdır).
// narrItems: [{offset, dur}] — offset çıktı zaman çizelgesindeki saniye.
// subFilter: varsa concat SONRASI görüntüye uygulanacak altyazı filtresi
// (subtitles=subs.srt:… — cwd=tmpDir ile göreli ad; sendcmd/altyazı deseninin aynısı).
function buildMoodFilterGraph(scenes, narrItems, subFilter) {
  const parts = [];
  const labels = [];
  scenes.forEach((s, i) => {
    parts.push(`[0:v]trim=${s.start}:${s.end},setpts=PTS-STARTPTS[v${i}]`);
    parts.push(`[0:a]atrim=${s.start}:${s.end},asetpts=PTS-STARTPTS[a${i}]`);
    labels.push(`[v${i}][a${i}]`);
  });
  parts.push(`${labels.join('')}concat=n=${scenes.length}:v=1:a=1[vcat][ca]`);
  // Altyazı her zaman zincirin sonunda: konum nihai kareye göre hesaplanır
  parts.push(subFilter ? `[vcat]${subFilter}[outv]` : '[vcat]null[outv]');
  if (!narrItems.length) {
    parts.push('[ca]anull[outa]');
    return parts.join(';');
  }
  // Anlatım çalarken özgün ses TAMAMEN susturulur (saha bulgusu: kısık arka
  // plan sesi anlatımın altında gürültü gibi duyuluyordu), bitince geri döner
  const spans = narrItems.map(n => `between(t,${n.offset.toFixed(2)},${(n.offset + n.dur).toFixed(2)})`).join('+');
  parts.push(`[ca]aformat=sample_rates=48000:channel_layouts=stereo,volume=0:enable='${spans}'[duck]`);
  const mixIns = ['[duck]'];
  narrItems.forEach((n, i) => {
    parts.push(`[${i + 1}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${Math.round(n.offset * 1000)}:all=1[n${i}]`);
    mixIns.push(`[n${i}]`);
  });
  // duration=first: çıktı uzunluğunu montaj sesi belirler; normalize=0 seviye korur
  parts.push(`${mixIns.join('')}amix=inputs=${narrItems.length + 1}:duration=first:normalize=0[outa]`);
  return parts.join(';');
}

// Sahne içine düşen transkript satırlarını çıktı zaman çizelgesine kaydırıp
// SRT üretir (montaja gömülecek altyazı). Sahne sınırında kırpılır.
function buildSceneSrt(segments, scenes) {
  const fmt = (sec) => {
    let ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000); ms %= 3600000;
    const m = Math.floor(ms / 60000); ms %= 60000;
    const s = Math.floor(ms / 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
  };
  const out = [];
  let idx = 1;
  let acc = 0;
  for (const sc of scenes) {
    for (const sg of segments) {
      if (sg.end <= sc.start || sg.start >= sc.end) continue;
      const s = Math.max(sg.start, sc.start) - sc.start + acc;
      const e = Math.min(sg.end, sc.end) - sc.start + acc;
      if (e - s < 0.2) continue;
      out.push(`${idx++}\n${fmt(s)} --> ${fmt(e)}\n${sg.text}`);
    }
    acc += sc.end - sc.start;
  }
  return out.length ? out.join('\n\n') + '\n' : '';
}

// Moodlar altyazı kenar boşlukları (PlayRes 384x288 ölçeği): üç platformun
// (TikTok/Shorts/Reels — bkz. Safe Zone şablonları) güvenli alan KESİŞİMİ —
// alt ~%22 açıklama şeridi (MarginV 66 ≈ %23) ve sağ ~%16 eylem sütunu
// (MarginL/R 64 ≈ %17) dışında kalır; altyazı hiçbir platform arayüzüne taşmaz.
const MOOD_SUB_MARGINS = 'MarginV=66,MarginL=64,MarginR=64';

// Montaj için video dosyası arar: önbellekteki tam video (mp4). _ai_audio
// yalnız-ses dosyası montaja yetmez (görüntü akışı yok) — bilinçli hariç.
function findCachedVideo(videoId) {
  if (!videoId) return null;
  try {
    const dir = cacheDirPath();
    const hit = fs.readdirSync(dir).find(f => f.startsWith(`${videoId}_`) && f.endsWith('.mp4') && !f.includes('_ai_'));
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

// Montaj robotu: medya çözümü (yerel dosya > önbellek videosu > tam indirme) →
// TTS (sahne başına) → filter graph → tek geçişte render. GPU→CPU düşüşü
// smarttrim-apply'daki gibi kendi süreç takibiyle yapılır.
ipcMain.handle('mood-render', async (e, { file, url, videoId, scenes, voiceId, ttsProvider, mood, outDir, baseName, subtitle, trans }) => {
  moodCancelled = false;
  const valid = (Array.isArray(scenes) ? scenes : [])
    .filter(s => isFinite(+s.start) && isFinite(+s.end) && +s.end > +s.start)
    .map(s => ({ start: +s.start, end: +s.end, narration: s.narration || null }));
  if (!valid.length) return { error: 'Montaj için sahne yok.' };
  const narrScenes = valid.filter(s => s.narration);
  if (narrScenes.length && !voiceId) return { error: 'Anlatıcı sesi seçilmedi.' };

  // Kesitlerin alınacağı video: yerel dosya > önbellekteki tam video > indir.
  // YouTube kaynağında video daha önce indirildiyse (kesme/kuyruk işi) önbellek
  // isabet eder; etmezse tam video bir kez önbelleğe alınır (sonraki mood
  // denemeleri ve kesim işleri de aynı dosyayı kullanır).
  let media = (file && fs.existsSync(file)) ? file : findCachedVideo(videoId);
  if (!media) {
    if (!videoId && !url) return { error: 'Dosya bulunamadı.' };
    const cacheDir = cacheDirPath();
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheName = `${videoId}_best.mp4`;
    const cacheFile = path.join(cacheDir, cacheName);
    moodSend({ stage: 'fetch', pct: 0 });
    const fragments = process.platform === 'win32' ? '8' : '1';
    const dl = await runMoodProc(YTDLP, [
      '--no-playlist', '--newline', '--progress', '--no-warnings', '-N', fragments,
      ...qualityArgs('best'), '--ffmpeg-location', FFMPEG,
      '-o', path.join(cacheDir, `${videoId}_best.%(ext)s`),
      url || `https://www.youtube.com/watch?v=${videoId}`
    ], (line) => {
      const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (m) moodSend({ stage: 'fetch', pct: parseFloat(m[1]) });
    });
    if (moodCancelled) return { cancelled: true };
    if (dl.code !== 0) return { error: extractError(dl.stderr) };
    if (!fs.existsSync(cacheFile)) return { error: 'İndirilen dosya bulunamadı.' };
    pruneCache(cacheDir, cacheName);
    media = cacheFile;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mood-out-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
  // Çıktı yeri: renderer söylerse orası (YouTube kaynağında kayıt klasörü);
  // yoksa kaynağın yanı. Önbellekten kesilen videoda ad, video başlığından gelir.
  const dir = (outDir && fs.existsSync(outDir)) ? outDir : path.dirname(media);
  const base = sanitizeName(baseName || path.basename(media, path.extname(media)));
  const target = uniquePath(path.join(dir, `${base} [mood-${mood || 'kurgu'}].mp4`));

  try {
    // 1) TTS: her anlatım ayrı MP3 (süreleri ofset/ducking hesabına girer)
    const narrItems = [];
    let done = 0;
    const offsets = [];
    let acc = 0;
    valid.forEach(s => { offsets.push(acc); acc += (s.end - s.start); });
    const totalSec = acc;
    for (let i = 0; i < valid.length; i++) {
      if (!valid[i].narration) continue;
      done++;
      moodSend({ stage: 'tts', idx: done, total: narrScenes.length });
      const mp3 = path.join(tmpDir, `narr${i}.mp3`);
      const t = await moodTts(ttsProvider, valid[i].narration, voiceId, mp3, tmpDir);
      if (moodCancelled || t.cancelled) { cleanup(); return { cancelled: true }; }
      if (t.error) { cleanup(); return t; }
      const dur = await probeDurationPrecise(mp3);
      if (!dur) { cleanup(); return { error: 'Seslendirme dosyası okunamadı.' }; }
      narrItems.push({ file: mp3, offset: offsets[i], dur });
    }

    // 1b) Altyazı (isteğe bağlı): plan transkripti önbellekten geri yüklenir
    // (cache isabeti — yeniden üretim yok), sahne aralıklarına düşen satırlar
    // çıktı zaman çizelgesine kaydırılıp gömülür. Transkript alınamazsa montaj
    // altyazısız sürer (süs katmanı, akışı düşürmez).
    let subFilter = null;
    if (subtitle && trans) {
      const tr = await ensureTranscript({ videoId, url, localFile: file || null, ...trans }, runMoodProc, moodSend, () => moodCancelled);
      if (moodCancelled || tr.cancelled) { cleanup(); return { cancelled: true }; }
      if (tr.segments && tr.segments.length) {
        const srt = buildSceneSrt(tr.segments, valid);
        if (srt) {
          if (ANIMATED_SUB_STYLES.has(subtitle.style)) {
            // Faz 16-B: animasyonlu stiller Moodlar'da da — sahne-kaydırmalı SRT
            // kelime çizelgesine çevrilir (segment bazlı orantısal tahmin; Moodlar
            // transkriptinde kelime zamanı yok), ASS kaynak boyutunda üretilir.
            // MarginV=66 (288 ölçeği) = MOOD_SUB_MARGINS'ın güvenli alan değeri.
            const words = srtToWords(srt);
            const dims = await probeDims(media);
            if (words.length) {
              subFilter = 'subtitles=' + writeKaraokeAss(tmpDir, words, subtitle.style, dims, 66, 'anim_mood.ass');
            }
          } else {
            fs.writeFileSync(path.join(tmpDir, 'subs.srt'), srt, 'utf8');
            const styleBase = SUBTITLE_STYLES[subtitle.style] || SUBTITLE_STYLES.kutulu;
            subFilter = `subtitles=subs.srt:force_style='${styleBase},${MOOD_SUB_MARGINS}'`;
          }
        }
      } else {
        console.error('[mood] altyazı için transkript alınamadı, altyazısız sürülüyor:', tr.error || '');
      }
    }

    // 2) Render
    const graph = buildMoodFilterGraph(valid, narrItems, subFilter);
    let speed = 0;
    const onLine = (line) => {
      const sp = line.match(/^speed=\s*([\d.]+)x/);
      if (sp) { speed = parseFloat(sp[1]); return; }
      const m = line.match(/^out_time=(\d+):(\d+):(\d+)/);
      if (m && totalSec > 0) {
        const tSec = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
        let eta = null;
        if (speed > 0) {
          const remain = Math.max(0, Math.round((totalSec - tSec) / speed));
          eta = `${String(Math.floor(remain / 60)).padStart(2, '0')}:${String(remain % 60).padStart(2, '0')}`;
        }
        moodSend({ stage: 'render', pct: Math.min(99.9, (tSec / totalSec) * 100), eta });
      }
    };
    const buildArgs = (hwaccel, venc) => [
      '-y', ...hwaccel, '-i', media,
      ...narrItems.flatMap(n => ['-i', n.file]),
      '-filter_complex', graph, '-map', '[outv]', '-map', '[outa]',
      ...venc, '-c:a', 'aac', '-b:a', '192k',
      '-progress', 'pipe:1', '-nostats', target
    ];
    moodSend({ stage: 'render', pct: 0 });
    const encoder = await getEncoder();
    let r = await runMoodProc(FFMPEG, buildArgs(hwaccelArgs(encoder), videoEncodeArgs(encoder, 20)), onLine, tmpDir);
    if (!moodCancelled && r.code !== 0 && encoder !== 'libx264') {
      win.webContents.send('log', `GPU kodlama (${encoder}) başarısız oldu, CPU ile devam ediliyor…`);
      r = await runMoodProc(FFMPEG, buildArgs([], videoEncodeArgs('libx264', 20)), onLine, tmpDir);
    }
    if (moodCancelled) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { cancelled: true }; }
    if (r.code !== 0) {
      cleanup();
      return { error: 'Montaj başarısız:\n' + r.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
    }
    cleanup();
    return { ok: true, outFile: target, duration: totalSec, narrated: narrItems.length };
  } catch (err) {
    try { fs.rmSync(target, { force: true }); } catch {}
    cleanup();
    return { error: err.message };
  }
});

// --- Faz 16-B: B-Roll köprüsü (Pexels) ---
// Konuşma videosuna görsel çeşitlilik: transkriptten Gemini ile "görsel an"lar
// çıkarılır, her biri için Pexels'tan stok video önerilir; kullanıcı onayladıklarını
// seçer, klipler indirilip tam kare kısa kesitler (özgün ses sürer) olarak gömülür.
// Kendi süreç/istek takibi (broll*) — diğer akışlardan tamamen bağımsız.
let brollProc = null;
let brollCancelled = false;
let brollAbort = null; // süren fetch (Gemini/Pexels/indirme) iptali

function runBrollProc(cmd, args, onLine, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv, cwd });
    brollProc = proc;
    const dec = new StringDecoder('utf8');
    let buf = '';
    let errBuf = '';
    proc.stdout.on('data', (d) => {
      buf += dec.write(d);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach((l) => { if (l.trim()) onLine(l); });
    });
    proc.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    proc.on('close', (code) => { if (brollProc === proc) brollProc = null; resolve({ code, stderr: errBuf }); });
    proc.on('error', (err) => { if (brollProc === proc) brollProc = null; resolve({ code: -1, stderr: err.message }); });
  });
}

ipcMain.handle('broll-cancel', () => {
  brollCancelled = true;
  if (brollProc) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(brollProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { brollProc.kill(); } catch {}
    }
  }
  if (brollAbort) { try { brollAbort.abort(); } catch {} }
});

function brollSend(p) { try { win.webContents.send('broll-progress', p); } catch {} }

function pexelsErrorMessage(status) {
  if (status === 401 || status === 403) return 'Pexels API anahtarı geçersiz. Ayarlar ekranından kontrol edin.';
  if (status === 429) return 'Pexels istek limiti doldu — bir süre sonra tekrar deneyin.';
  if (status >= 500) return 'Pexels hizmetinde geçici bir sorun var, sonra tekrar deneyin.';
  return `Pexels isteği başarısız (HTTP ${status}).`;
}

// Pexels video araması: en uygun (≤1080p, mp4) dosya + küçük görsel döner
async function pexelsSearch(query, key) {
  const ctrl = new AbortController();
  brollAbort = ctrl;
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 30000);
  try {
    const res = await fetch(
      `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=3&orientation=landscape`,
      { headers: { Authorization: key }, signal: ctrl.signal }
    );
    if (!res.ok) return { error: pexelsErrorMessage(res.status) };
    const data = await res.json();
    for (const v of (data.videos || [])) {
      const files = (v.video_files || [])
        .filter(f => f.file_type === 'video/mp4' && f.height && f.height <= 1080)
        .sort((a, b) => (b.height || 0) - (a.height || 0));
      if (files.length) {
        return { ok: true, videoUrl: files[0].link, thumb: v.image, videoDur: v.duration, pexelsUrl: v.url };
      }
    }
    return { ok: true, videoUrl: null }; // sonuç yok — aday atlanır
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'İstek zaman aşımına uğradı.' : ('Pexels erişilemedi: ' + err.message) };
  } finally {
    clearTimeout(timer);
    if (brollAbort === ctrl) brollAbort = null;
  }
}

ipcMain.handle('broll-analyze', async (e, { file, videoId, model }) => {
  brollCancelled = false;
  if (!file || !fs.existsSync(file)) return { error: 'Dosya bulunamadı.' };
  const key = (loadSettings().pexelsKey || '').trim();
  if (!key) return { error: 'Pexels API anahtarı girilmemiş. Ayarlar ekranından ücretsiz bir anahtar ekleyin (pexels.com/api).' };
  const meta = await probeMedia(file);
  if (!meta.duration || !meta.w) return { error: 'Video bilgisi okunamadı — dosya bozuk veya desteklenmiyor olabilir.' };

  try {
    // 1) Transkript (ortak gövde + önbellek — AI Araçları/Moodlar ile paylaşılır)
    const tr = await ensureTranscript(
      { videoId, localFile: file, source: 'whisper', model: model || 'small' },
      runBrollProc, brollSend, () => brollCancelled
    );
    if (brollCancelled || tr.cancelled) return { cancelled: true };
    if (tr.error) return { error: tr.error };
    const segments = tr.segments || [];
    if (!segments.length) return { error: 'Bu videoda kullanılabilir konuşma bulunamadı.' };

    // 2) Gemini: görsel anlar (TR anahtar kelime + EN stok arama sorgusu + saniye)
    brollSend({ stage: 'gemini' });
    const t = aiTranscriptBlock(segments, null);
    const prompt = [
      'Sen bir video editörü asistanısın. Aşağıda konuşma videosunun zaman damgalı',
      'transkripti var ("[başlangıç-bitiş] metin", saniye cinsinden).',
      'Görev: izleyiciyi ekranda tutmak için araya stok görüntü (B-Roll) girilecek',
      '5-8 "görsel an" seç. Her an için: somut ve GÖRSELLEŞTİRİLEBİLİR bir kavram seç',
      '(soyut kavramları alma), o kavramın konuşulduğu saniyeyi ver.',
      'Kurallar: anlar birbirinden en az 6 saniye uzak olsun; video sınırları içinde kalsın.',
      'Yalnızca şu JSON şemasıyla yanıt ver:',
      '{"moments":[{"time":sayı,"keyword":"Türkçe kavram","query":"english stock search query"}]}',
      '',
      'Transkript:',
      t.text
    ].join('\n');
    const r = await geminiRequest(prompt, 0.4, (c) => { brollAbort = c; }, () => brollCancelled);
    if (r.error || r.cancelled) return r;
    let moments = (Array.isArray((r.data || {}).moments) ? r.data.moments : [])
      .filter(m => isFinite(+m.time) && m.query)
      .map(m => ({ time: Math.max(0, Math.min(meta.duration - 3, +(+m.time).toFixed(1))), keyword: String(m.keyword || m.query).slice(0, 60), query: String(m.query).slice(0, 80) }))
      .sort((a, b) => a.time - b.time)
      .slice(0, 8);
    // ≥6 sn aralık zorla (Gemini'ye rağmen)
    moments = moments.filter((m, i) => i === 0 || m.time - moments[i - 1].time >= 6);
    if (!moments.length) return { error: 'Görsel an bulunamadı — video çok kısa olabilir.' };

    // 3) Pexels aramaları (sıralı — istek limiti nazikliği)
    const items = [];
    for (let i = 0; i < moments.length; i++) {
      if (brollCancelled) return { cancelled: true };
      brollSend({ stage: 'search', pct: (i / moments.length) * 100 });
      const s = await pexelsSearch(moments[i].query, key);
      if (s.error) return { error: s.error }; // anahtar/limit sorunu — tümünü kes
      if (s.videoUrl) {
        items.push({ id: i, ...moments[i], thumb: s.thumb, videoUrl: s.videoUrl, videoDur: s.videoDur });
      }
    }
    if (!items.length) return { error: 'Pexels\'ta uygun stok video bulunamadı — farklı bir video deneyin.' };
    return { ok: true, duration: meta.duration, items };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('broll-render', async (e, { file, items }) => {
  brollCancelled = false;
  if (!file || !fs.existsSync(file)) return { error: 'Dosya bulunamadı.' };
  const meta = await probeMedia(file);
  if (!meta.duration || !meta.w) return { error: 'Video bilgisi okunamadı.' };
  const CLIP = 2.5; // saniye — tam kare b-roll kesit uzunluğu
  // Kelepçe + örtüşme temizliği (savunmacı — analizden gelenler zaten aralıklı)
  const picks = (Array.isArray(items) ? items : [])
    .filter(x => x && x.videoUrl && isFinite(+x.time))
    .map(x => ({ time: Math.max(0.5, Math.min(meta.duration - CLIP - 0.5, +x.time)), videoUrl: x.videoUrl }))
    .sort((a, b) => a.time - b.time)
    .filter((x, i, arr) => i === 0 || x.time - arr[i - 1].time >= CLIP + 0.5)
    .slice(0, 8);
  if (!picks.length) return { error: 'Gömülecek b-roll seçilmedi.' };

  const target = uniquePath(path.join(
    path.dirname(file),
    `${path.basename(file, path.extname(file))} [broll].mp4`
  ));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-broll-'));
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };

  try {
    // 1) Seçilen klipleri indir (başarısız olan loglanıp atlanır)
    const downloaded = [];
    for (let i = 0; i < picks.length; i++) {
      if (brollCancelled) { cleanup(); return { cancelled: true }; }
      brollSend({ stage: 'download', pct: (i / picks.length) * 100 });
      const ctrl = new AbortController();
      brollAbort = ctrl;
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 60000);
      try {
        const res = await fetch(picks[i].videoUrl, { signal: ctrl.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        const p = path.join(tmpDir, `broll_${i}.mp4`);
        fs.writeFileSync(p, buf);
        downloaded.push({ time: picks[i].time, file: `broll_${i}.mp4` });
      } catch (err) {
        win.webContents.send('log', `B-roll klibi indirilemedi, atlandı: ${err.message}`);
      } finally {
        clearTimeout(timer);
        if (brollAbort === ctrl) brollAbort = null;
      }
    }
    if (brollCancelled) { cleanup(); return { cancelled: true }; }
    if (!downloaded.length) { cleanup(); return { error: 'Hiçbir b-roll klibi indirilemedi.' }; }

    // 2) Overlay grafiği: her klip kaynak boyutuna ölçek+kırp, kendi zamanına
    //    kaydırılır (setpts=+T/TB), enable aralığında ana görüntünün üstüne biner.
    //    Özgün ses aynen sürer (0:a).
    const W = meta.w, H = meta.h;
    const parts = [];
    let prev = '[0:v]';
    downloaded.forEach((d, i) => {
      parts.push(`[${i + 1}:v]trim=0:${CLIP},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=30,setpts=PTS+${d.time}/TB[b${i}]`);
      const out = i === downloaded.length - 1 ? '[outv]' : `[m${i}]`;
      parts.push(`${prev}[b${i}]overlay=enable='between(t,${d.time},${d.time + CLIP})':eof_action=pass${out}`);
      prev = `[m${i}]`;
    });
    const graph = parts.join(';');

    let speed = 0;
    const onLine = (line) => {
      const sp = line.match(/^speed=\s*([\d.]+)x/);
      if (sp) { speed = parseFloat(sp[1]); return; }
      const m = line.match(/^out_time=(\d+):(\d+):(\d+)/);
      if (m && meta.duration > 0) {
        const tSec = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
        let eta = null;
        if (speed > 0) {
          const remain = Math.max(0, Math.round((meta.duration - tSec) / speed));
          eta = `${String(Math.floor(remain / 60)).padStart(2, '0')}:${String(remain % 60).padStart(2, '0')}`;
        }
        brollSend({ stage: 'render', pct: Math.min(99.9, (tSec / meta.duration) * 100), eta });
      }
    };
    const buildArgs = (hwaccel, venc) => [
      '-y', ...hwaccel, '-i', file,
      ...downloaded.flatMap(d => ['-i', d.file]),
      '-filter_complex', graph, '-map', '[outv]', '-map', '0:a?',
      ...venc, '-c:a', 'aac', '-b:a', '192k',
      '-progress', 'pipe:1', '-nostats', target
    ];
    brollSend({ stage: 'render', pct: 0 });
    const encoder = await getEncoder();
    let r = await runBrollProc(FFMPEG, buildArgs(hwaccelArgs(encoder), videoEncodeArgs(encoder, 20)), onLine, tmpDir);
    if (!brollCancelled && r.code !== 0 && encoder !== 'libx264') {
      win.webContents.send('log', `GPU kodlama (${encoder}) başarısız oldu, CPU ile devam ediliyor…`);
      r = await runBrollProc(FFMPEG, buildArgs([], videoEncodeArgs('libx264', 20)), onLine, tmpDir);
    }
    if (brollCancelled) { try { fs.rmSync(target, { force: true }); } catch {} cleanup(); return { cancelled: true }; }
    if (r.code !== 0) {
      cleanup();
      return { error: 'B-roll gömme başarısız:\n' + r.stderr.split(/\r?\n/).filter(Boolean).slice(-4).join('\n') };
    }
    cleanup();
    return { ok: true, outFile: target, count: downloaded.length };
  } catch (err) {
    try { fs.rmSync(target, { force: true }); } catch {}
    cleanup();
    return { error: err.message };
  }
});

// Review generation owns its subprocess, independent of the export queue.
let subtitleReviewBusy = false, subtitleReviewProc = null, subtitleReviewCancelled = false;
function cancelSubtitleReview() {
  subtitleReviewCancelled = true;
  if (subtitleReviewProc) {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(subtitleReviewProc.pid), '/T', '/F'], { windowsHide: true });
    else subtitleReviewProc.kill('SIGTERM');
  }
}
ipcMain.handle('subtitle-review-cancel', cancelSubtitleReview);
app.on('before-quit', cancelSubtitleReview);
ipcMain.handle('subtitle-review', async (e, opts) => {
  if (subtitleReviewBusy || currentProc) return { error: 'Devam eden işlemin tamamlanmasını bekleyin.' };
  const { start, duration } = opts;
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0) return { error: 'Altyazı aralığı geçersiz.' };
  subtitleReviewBusy = true; subtitleReviewCancelled = false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trimtube-sub-review-'));
  const runner = (cmd, args, onLine) => new Promise(resolve => {
    if (subtitleReviewCancelled) return resolve({ code: -1, stderr: 'İptal edildi.' });
    const proc = spawn(cmd, args, { windowsHide: true, env: procEnv }); subtitleReviewProc = proc;
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
    let stderr = '', pending = '';
    const consume = data => { pending += data.toString(); const lines = pending.split(/[\r\n]+/); pending = lines.pop(); lines.forEach(onLine); };
    proc.stdout.on('data', consume);
    proc.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); consume(data); });
    proc.on('error', err => { if (subtitleReviewProc === proc) subtitleReviewProc = null; resolve({ code: -1, stderr: err.message }); });
    proc.on('close', code => { if (subtitleReviewProc === proc) subtitleReviewProc = null; resolve({ code, stderr }); });
  });
  try {
    let content, words = [];
    const shared = TranscriptStore.get(cacheDirPath(), opts, { start, duration });
    if (shared) {
      content = ReviewData.serialize(shared.segments); words = shared.words;
      win.webContents.send('subtitle-review-progress', { message: 'Ortak transkriptten alındı; yeniden çözümleme yapılmadı.' });
    } else if (opts.source === 'youtube') {
      const res = await fetchSubtitle(opts.url, opts.videoId, opts.lang, opts.auto, runner);
      if (res.error) return res;
      content = shiftSrt(fs.readFileSync(res.path, 'utf8'), start, duration);
    } else {
      let media = opts.localFile || findCachedMedia(opts.videoId);
      if (!media && opts.url) {
        media = path.join(tmp, 'source.audio');
        win.webContents.send('subtitle-review-progress', { message: 'Altyazı için kaynak ses alınıyor…' });
        const dl = await runner(YTDLP, ['--no-playlist', '--no-warnings', '-f', 'bestaudio/b', '-o', media, opts.url], () => {});
        if (subtitleReviewCancelled) return { cancelled: true };
        if (dl.code !== 0 || !fs.existsSync(media)) return { error: 'Kaynak ses alınamadı: ' + extractError(dl.stderr) };
      }
      if (!media) return { error: 'Önce videoyu açın.' };
      const res = await transcribeSubtitle(media, opts.videoId, ['tiny', 'base', 'small', 'medium'].includes(opts.model) ? opts.model : 'small', { start: String(start), end: String(start + duration) }, duration, tmp, true, runner, () => subtitleReviewCancelled, (channel, value) => win.webContents.send('subtitle-review-progress', channel === 'progress' ? { pct: value } : { message: value }));
      if (res.error || res.cancelled) return res;
      content = fs.readFileSync(res.path, 'utf8');
      if(res.wordsPath) words = JSON.parse(fs.readFileSync(res.wordsPath,'utf8')).words || [];
    }
    if (subtitleReviewCancelled) return { cancelled: true };
    // Rolling captions may overlap; end the preceding cue at the next start.
    const cues = parseSrtSegments(content).sort((a, b) => a.start - b.start);
    cues.forEach((cue, i) => { cue.end = Math.min(duration, cue.end, cues[i + 1]?.start ?? duration); });
    const srt = ReviewData.serialize(ReviewData.parse(ReviewData.serialize(cues.filter(c => c.end > c.start)), duration));
    if (!shared) {
      const absolute = c => ({ ...c, start: c.start + start, end: c.end + start });
      try { TranscriptStore.put(cacheDirPath(), opts, { source: opts.source === 'youtube' ? 'youtube' : 'whisper', model: opts.model || 'small', lang: opts.lang, auto: opts.auto, segments: ReviewData.parse(srt).map(absolute), words: words.map(absolute) }, { start, duration }); } catch {}
    }
    return { srt, words: ReviewData.alignedWords(ReviewData.parse(srt),words), cachedHit: !!shared };
  } catch (err) { return { error: err.message }; }
  finally { subtitleReviewBusy = false; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

// Anlatımlı video: metin/URL → duygu etiketli senaryo → TTS → HyperFrames (voice-video.js)
require('./voice-video').register({ ipcMain, app, getWin: () => win, loadSettings, providerClient, ffmpeg: FFMPEG, procEnv, uniquePath, sanitizeName, resolvePython, dialog });
