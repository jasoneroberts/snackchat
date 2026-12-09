import { useEffect, useRef, useState } from "react";
import { normalizeBarcode } from "../../shared/barcode";
import { getDetector } from "../lib/barcodeDetector";

/**
 * Full-screen camera that reads the barcode on a snack packet.
 *
 * It opens the back camera, and several times a second hands the current
 * video frame to the barcode reader (lib/barcodeDetector.ts). A code only
 * counts once it reads the same twice in a row and its check digit adds up
 * (shared/barcode.ts), which weeds out a misread from a blurry frame. Then
 * the phone buzzes, the camera turns off and onCode gets the barcode.
 *
 * No camera (a laptop, or the camera blocked in settings)? The numbers under
 * the barcode can be typed in instead.
 */
export function BarcodeScanner({ onCode, onCancel }: { onCode: (code: string) => void; onCancel: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [typedError, setTypedError] = useState<string | null>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let last: string | null = null;

    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop()); // turns the camera light off
    };

    const scan = async (detector: Awaited<ReturnType<typeof getDetector>>) => {
      if (stopped) return;
      const el = video.current;
      if (el && el.readyState >= 2) {
        try {
          const found = await detector.detect(el);
          const code = found.map((b) => normalizeBarcode(b.rawValue)).find((c): c is string => !!c) ?? null;
          if (code && code === last) {
            navigator.vibrate?.(60);
            stop();
            onCode(code);
            return;
          }
          last = code;
        } catch {
          // A frame the reader couldn't handle; try the next one.
        }
      }
      timer = setTimeout(() => scan(detector), 120);
    };

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setProblem("This browser can't use the camera here. Type the numbers under the barcode instead.");
        setTyping(true);
        return;
      }
      try {
        // Ask for the camera and load the reader at the same time.
        const [media, detector] = await Promise.all([
          navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          }),
          getDetector(),
        ]);
        if (stopped) return media.getTracks().forEach((t) => t.stop());
        stream = media;
        const el = video.current!;
        el.srcObject = media;
        await el.play().catch(() => {});
        scan(detector);
      } catch (err) {
        const name = (err as { name?: string })?.name;
        setProblem(
          name === "NotAllowedError"
            ? "Crunchd isn't allowed to use the camera. Allow it in your browser's settings, or type the numbers under the barcode."
            : name === "NotFoundError" || name === "OverconstrainedError"
              ? "No camera found. Type the numbers under the barcode instead."
              : "The scanner didn't start. Type the numbers under the barcode instead.",
        );
        setTyping(true);
      }
    })();

    return stop;
    // onCode is read when a code turns up, not as a reason to restart the camera.
  }, []);

  // Not a <form>: the scanner sits inside the check-in form, and forms can't nest.
  const submitTyped = () => {
    const code = normalizeBarcode(typed);
    if (!code) return setTypedError("That doesn't look like a barcode. Check the numbers (usually 13 of them).");
    onCode(code);
  };

  return (
    <div className="scanner" role="dialog" aria-label="Scan a barcode">
      <div className="cropper-top">
        <button type="button" className="link-button" onClick={onCancel}>
          Cancel
        </button>
        <b>Scan the barcode</b>
        <span style={{ width: 48 }} />
      </div>
      <div className="scanner-stage">
        <video ref={video} playsInline muted autoPlay />
        {!problem && <div className="scanner-frame" aria-hidden="true" />}
        {problem && <p className="scanner-problem">{problem}</p>}
      </div>
      <div className="scanner-bottom">
        {typing ? (
          <div className="row typed-barcode">
            <input
              className="grow"
              inputMode="numeric"
              autoComplete="off"
              placeholder="5000328…"
              aria-label="Barcode numbers"
              value={typed}
              autoFocus
              onChange={(e) => {
                setTyped(e.target.value);
                setTypedError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault(); // don't send the check-in form
                  submitTyped();
                }
              }}
            />
            <button type="button" className="button" onClick={submitTyped} disabled={typed.replace(/\D/g, "").length < 8}>
              Look up
            </button>
          </div>
        ) : (
          <>
            <span className="small">Hold the packet's barcode inside the box.</span>
            <button type="button" className="link-button small" onClick={() => setTyping(true)}>
              Type the numbers instead
            </button>
          </>
        )}
        {typedError && <p className="error no-margin">{typedError}</p>}
      </div>
    </div>
  );
}
