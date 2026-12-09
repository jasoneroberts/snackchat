// Reading barcodes from the camera.
//
// Chrome on Android has a barcode reader built in (the Barcode Detection
// API). Safari on iPhone doesn't, so there we load a WebAssembly build of
// ZXing, the open-source barcode library, through the `barcode-detector`
// package, which copies the built-in API's shape so the rest of the code
// doesn't care which one it got. That download (about 1 MB) only happens on
// phones without the built-in one, and only the first time someone taps
// Scan; the browser caches it after that.
//
// The .wasm file is served from our own site (Vite copies it into the build
// and gives us its URL), not from a CDN, so scanning doesn't depend on
// anyone else's server.

import { SNACK_BARCODE_FORMATS } from "../../shared/barcode";

export interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}

type DetectorClass = {
  new (options: { formats: string[] }): Detector;
  getSupportedFormats(): Promise<string[]>;
};

let loading: Promise<Detector> | null = null;

/** One shared detector for the whole app, made the first time it's needed. */
export function getDetector(): Promise<Detector> {
  loading ??= makeDetector().catch((err) => {
    loading = null; // let the next tap try again
    throw err;
  });
  return loading;
}

async function makeDetector(): Promise<Detector> {
  const native = (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (native) {
    const supported = await native.getSupportedFormats().catch(() => [] as string[]);
    if (SNACK_BARCODE_FORMATS.every((f) => supported.includes(f))) return new native({ formats: [...SNACK_BARCODE_FORMATS] });
  }
  const [{ BarcodeDetector, prepareZXingModule }, { default: wasmUrl }] = await Promise.all([
    import("barcode-detector/ponyfill"),
    import("zxing-wasm/reader/zxing_reader.wasm?url"),
  ]);
  prepareZXingModule({
    overrides: { locateFile: (path: string, prefix: string) => (path.endsWith(".wasm") ? wasmUrl : prefix + path) },
    fireImmediately: true, // start the download now, while the camera warms up
  });
  return new BarcodeDetector({ formats: [...SNACK_BARCODE_FORMATS] });
}
