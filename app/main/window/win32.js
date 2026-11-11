'use strict';
// Win32 함수 묶음(koffi). 불러오기 실패 시 available=false로 두고 나머지 기능은 계속 동작한다.
// HWND는 intptr(Number)로 다룬다. 좌표는 모두 물리 픽셀.

let koffi = null;
let api = null;

function load() {
  if (api) return api;
  if (process.platform !== 'win32') { api = { available: false }; return api; }
  try {
    koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const dwmapi = koffi.load('dwmapi.dll');

    const RECT = koffi.struct('L2D_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
    const MONITORINFO = koffi.struct('L2D_MONITORINFO', {
      cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32',
    });
    const EnumProc = koffi.proto('bool __stdcall L2D_EnumWindowsProc(intptr hwnd, intptr lParam)');
    const MONITORINFOEX = koffi.struct('L2D_MONITORINFOEXW', {
      cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32', szDevice: koffi.array('char16_t', 32, 'String'),
    });
    const MonProc = koffi.proto('bool __stdcall L2D_MonitorEnumProc(intptr hMon, intptr hdc, void *rc, intptr lParam)');

    const f = {
      GetForegroundWindow: user32.func('intptr __stdcall GetForegroundWindow()'),
      GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr hWnd, _Out_ L2D_RECT *r)'),
      MonitorFromWindow: user32.func('intptr __stdcall MonitorFromWindow(intptr hWnd, uint32 flags)'),
      GetMonitorInfoW: user32.func('bool __stdcall GetMonitorInfoW(intptr hMon, _Inout_ L2D_MONITORINFO *mi)'),
      GetMonitorInfoExW: user32.func('bool __stdcall GetMonitorInfoW(intptr hMon, _Inout_ L2D_MONITORINFOEXW *mi)'),
      EnumDisplayMonitors: user32.func('bool __stdcall EnumDisplayMonitors(intptr hdc, void *clip, L2D_MonitorEnumProc *cb, intptr lParam)'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr hWnd, void *buf, int max)'),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr hWnd, void *buf, int max)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr hWnd)'),
      IsIconic: user32.func('bool __stdcall IsIconic(intptr hWnd)'),
      IsZoomed: user32.func('bool __stdcall IsZoomed(intptr hWnd)'),
      IsWindow: user32.func('bool __stdcall IsWindow(intptr hWnd)'),
      GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hWnd, _Out_ uint32 *pid)'),
      EnumWindows: user32.func('bool __stdcall EnumWindows(L2D_EnumWindowsProc *cb, intptr lParam)'),
      SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr hWnd, intptr after, int x, int y, int cx, int cy, uint32 flags)'),
      GetWindowLongPtrW: user32.func('intptr __stdcall GetWindowLongPtrW(intptr hWnd, int index)'),
      GetWindow: user32.func('intptr __stdcall GetWindow(intptr hWnd, uint32 cmd)'),
      GetAsyncKeyState: user32.func('int16 __stdcall GetAsyncKeyState(int vKey)'),
      DwmGetWindowAttribute: dwmapi.func('int32 __stdcall DwmGetWindowAttribute(intptr hWnd, uint32 attr, void *out, uint32 size)'),
    };
    api = { available: true, f, RECT, MONITORINFO, EnumProc };
  } catch (err) {
    console.warn('[window/win32] koffi 사용 불가:', err.message);
    api = { available: false, error: err.message };
  }
  return api;
}

const available = () => load().available;

function str(fn, hwnd, max = 256) {
  const buf = Buffer.alloc(max * 2);
  const n = fn(hwnd, buf, max);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

function className(hwnd) { return available() ? str(api.f.GetClassNameW, hwnd) : ''; }
function windowText(hwnd) { return available() ? str(api.f.GetWindowTextW, hwnd, 512) : ''; }

function toRect(r) { return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top }; }

function windowRect(hwnd) {
  if (!available()) return null;
  const r = {};
  if (!api.f.GetWindowRect(hwnd, r)) return null;
  return toRect(r);
}

// DWM 기준 실제 보이는 틀(그림자 제외). 실패하면 GetWindowRect.
function frameRect(hwnd) {
  if (!available()) return null;
  const buf = Buffer.alloc(16);
  if (api.f.DwmGetWindowAttribute(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, buf, 16) === 0) {
    const l = buf.readInt32LE(0), t = buf.readInt32LE(4), r = buf.readInt32LE(8), b = buf.readInt32LE(12);
    return { x: l, y: t, width: r - l, height: b - t };
  }
  return windowRect(hwnd);
}

function isCloaked(hwnd) {
  if (!available()) return false;
  const buf = Buffer.alloc(4);
  if (api.f.DwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, buf, 4) !== 0) return false;
  return buf.readUInt32LE(0) !== 0;
}

function processId(hwnd) {
  if (!available()) return 0;
  const out = [0];
  api.f.GetWindowThreadProcessId(hwnd, out);
  return out[0] >>> 0;
}

function isWindow(hwnd) { return available() && !!api.f.IsWindow(hwnd); }
function isVisible(hwnd) { return available() && !!api.f.IsWindowVisible(hwnd); }
function isIconic(hwnd) { return available() && !!api.f.IsIconic(hwnd); }
function foreground() { return available() ? api.f.GetForegroundWindow() : 0; }
function isZoomed(hwnd) { return available() && !!api.f.IsZoomed(hwnd); }
function style(hwnd) { return available() ? Number(api.f.GetWindowLongPtrW(hwnd, -16)) >>> 0 : 0; }
function exStyle(hwnd) { return available() ? Number(api.f.GetWindowLongPtrW(hwnd, -20)) : 0; }
function owner(hwnd) { return available() ? api.f.GetWindow(hwnd, 4 /* GW_OWNER */) : 0; }

// 모니터 전체/작업 영역(물리 픽셀)
function monitorOf(hwnd) {
  if (!available()) return null;
  const hMon = api.f.MonitorFromWindow(hwnd, 2 /* MONITOR_DEFAULTTONEAREST */);
  if (!hMon) return null;
  const mi = { cbSize: 40, rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 }, rcWork: { left: 0, top: 0, right: 0, bottom: 0 }, dwFlags: 0 };
  if (!api.f.GetMonitorInfoW(hMon, mi)) return null;
  return { handle: hMon, monitor: toRect(mi.rcMonitor), work: toRect(mi.rcWork), primary: (mi.dwFlags & 1) === 1 };
}

// 모니터 목록과 Windows 장치 이름(\\.\DISPLAYn). Windows 설정의 디스플레이 번호와 맞추는 데 쓴다(물리 픽셀)
function monitors() {
  if (!available()) return [];
  const out = [];
  try {
    const hs = [];
    api.f.EnumDisplayMonitors(0, null, (h) => { hs.push(h); return true; }, 0);
    for (const h of hs) {
      const mi = { cbSize: 104, rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 }, rcWork: { left: 0, top: 0, right: 0, bottom: 0 }, dwFlags: 0, szDevice: '' };
      if (!api.f.GetMonitorInfoExW(h, mi)) continue;
      const m = /DISPLAY(\d+)/i.exec(String(mi.szDevice || ''));
      out.push({ handle: h, device: String(mi.szDevice || ''), number: m ? Number(m[1]) : null, monitor: toRect(mi.rcMonitor), work: toRect(mi.rcWork), primary: (mi.dwFlags & 1) === 1 });
    }
  } catch (err) { console.warn('[window/win32] 모니터 목록 실패', err.message); }
  return out;
}

// 최상위 창을 위→아래(Z 순서)로 나열
function enumWindows() {
  if (!available()) return [];
  const list = [];
  api.f.EnumWindows((h) => { list.push(h); return true; }, 0);
  return list;
}

// 맨 뒤로 보내기(HWND_BOTTOM). 활성화하지 않는다.
function sendToBottom(hwnd) {
  if (!available()) return false;
  return !!api.f.SetWindowPos(hwnd, 1, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
}

// 맨 위(HWND_TOPMOST) 표시가 빠졌으면 다시 붙인다. 활성화·이동하지 않는다. 다시 붙였으면 true.
function ensureTopmost(hwnd) {
  if (!available() || !hwnd) return false;
  if ((exStyle(hwnd) & 0x8) !== 0) return false;
  return !!api.f.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
}

function isLeftButtonDown() {
  if (!available()) return null;
  return (api.f.GetAsyncKeyState(0x01) & 0x8000) !== 0;
}

// Electron getNativeWindowHandle() 버퍼 → Number
function hwndFromBuffer(buf) {
  if (!buf) return 0;
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

module.exports = {
  load, available, className, windowText, windowRect, frameRect, isCloaked, processId,
  isWindow, isVisible, isIconic, isZoomed, style, foreground, exStyle, owner, monitorOf, monitors, enumWindows,
  sendToBottom, ensureTopmost, isLeftButtonDown, hwndFromBuffer,
};
