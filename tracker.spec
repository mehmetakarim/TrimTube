# PyInstaller spec — tracker.py'yi tek dosyalik calistirilabilir hale getirir
# (Faz 10-B: kurulumsuz kisi takibi). ONNX modelleri exe'nin icine gomulur;
# calisirken sys._MEIPASS altina acilir (bkz. tracker.py DIR mantigi).
import sys
#
# Kullanim (her platformda CI'de):
#   pyinstaller tracker.spec
# Cikti: dist/tracker(.exe)
#
# Cross-platform: datas ayirici (';' vs ':') PyInstaller tarafindan otomatik
# ele alinir cunku tuple listesi kullaniyoruz.

a = Analysis(
    ['tracker.py'],
    pathex=[],
    binaries=[],
    datas=[
        ('face_detection_yunet_2023mar.onnx', '.'),
        ('face_recognition_sface_2021dec.onnx', '.'),
        ('renderer/subtle-engine/group/*.py', 'subtle/group'),
        ('renderer/subtle-engine/matte/matte.py', 'subtle/matte'),
    ],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # Gereksiz agir modulleri disla — exe boyutunu kucultur (yalniz cv2+numpy gerek).
    # DIKKAT: tracker.py'nin GERCEKTEN kullandiklari asla dislanmamali —
    # argparse, math, os, sys ve wave (load_audio_env ses zarfi icin).
    excludes=[
        'tkinter', 'matplotlib', 'PIL', 'scipy', 'pandas', 'pytest',
        # v1.17.1 boyut kucultme: paketleme/test/dokuman araclari calisma
        # zamaninda gerekmez
        'unittest', 'doctest', 'pydoc', 'pip', 'setuptools', 'wheel',
        'lib2to3', 'sqlite3',
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='tracker',
    debug=False,
    bootloader_ignore_signals=False,
    # strip: ikili sembol tablolarini temizler (Linux/macOS'ta kucuk boyut kazanci).
    # WINDOWS'TA ASLA ACILMAMALI — v1.18.0'daki "kisi takibi hic calismiyor"
    # hatasinin kok nedeni buydu (v1.17.1 boyut turunda acilmisti):
    #   CI Windows isi `shell: bash` kullaniyor, PATH'inde binutils `strip.exe`
    #   var → PyInstaller pakete kopyaladigi TUM ikilileri strip'liyor. Windows
    #   PE'lerinde strip `.reloc` bolumunu de siliyor: gomulu
    #   `api-ms-win-crt-*.dll` yonlendirici DLL'leri relokasyonsuz kaliyor
    #   (characteristics 0x222e, bolum sayisi 3 → 2). ASLR altinda taban adresi
    #   degistirilemeyen bu DLL'ler yuklenemiyor; python312.dll onlara bagimli
    #   oldugu icin bootloader'da
    #   "Failed to load Python DLL ... LoadLibrary: Bellek konumuna gecersiz erisim"
    #   (ERROR_NOACCESS 998) olarak patliyor.
    # Not: bozuk DLL'ler, CRT modulleri ZATEN yuklu bir surecte (ornegin
    # PowerShell) test edilirse sorunsuz gorunur — Windows ayni isimli modulu
    # yeniden yuklemez. Bu yuzden dogrulama MUTLAKA temiz bir surecte
    # (dondurulmus ikiliyi calistirarak) yapilmali; CI'daki duman testi bunu yapar.
    # upx da KAPALI kalmali — Windows'ta antivirus yanlis pozitifine yol aciyor.
    strip=sys.platform != 'win32',
    upx=False,
    runtime_tmpdir=None,
    console=True,          # stdout/stderr (PROGRESS/DONE/ERROR) gorunmeli
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
