import { useEffect, useRef, useState } from "react";
import { cameraStream, holdCamera, releaseCamera } from "../lib/camera";

type FaceDetectorLike = { detect: (source: HTMLVideoElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>> };
type FaceDetectorCtor = new (options?: { fastMode?: boolean; maxDetectedFaces?: number }) => FaceDetectorLike;
type FaceStatus = { authenticated?: boolean; enrolled?: boolean; samples?: number; lastEnrolledAt?: string | null; ok?: boolean; error?: string };
type FaceResult = { ok?: boolean; authenticated?: boolean; enrolled?: boolean; samples?: number; saved?: number; score?: number; reason?: string; error?: string };

async function requestJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  const text = await response.text(); let data: any = null; try { data = JSON.parse(text); } catch { data = null; }
  if (!response.ok) { const msg = data?.error || data?.text || text || `HTTP ${response.status}`; throw new Error(String(msg).slice(0, 240)); }
  return (data ?? {}) as T;
}

function makeDetector(): FaceDetectorLike | null { const Ctor = (window as any).FaceDetector as FaceDetectorCtor | undefined; if (!Ctor) return null; try { return new Ctor({ fastMode: true, maxDetectedFaces: 1 }); } catch { return null; } }

export function CornerCam({ autoAuth = true, autoEnrollIfMissing = true, allowControls = false, onOpenChange }: { autoAuth?: boolean; autoEnrollIfMissing?: boolean; allowControls?: boolean; onOpenChange?: (open: boolean) => void }) {
  // Off at start, deliberately. On this machine Chrome's speech recognition
  // returns no transcripts at all while a camera stream is open, so a camera
  // that is on for the sake of a preview leaves JARVIS deaf and stuck on
  // standby. The panel is still one click away.
  const [open, setOpen] = useState(false);
  const [cameraStatus, setCameraStatus] = useState<"off" | "starting" | "on">("off");
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [faceStatus, setFaceStatus] = useState<FaceStatus | null>(null);
  const [busy, setBusy] = useState<null | "enroll" | "auth" | "clear">(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);

  const busyRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => { onOpenChangeRef.current?.(open); }, [open]);
  useEffect(() => { busyRef.current = busy !== null; }, [busy]);

  async function fetchStatus() { try { const s = await requestJson<FaceStatus>("/face/status"); setFaceStatus(s); return s; } catch { return null; } }
  useEffect(() => { void fetchStatus(); }, []);

  // Only release our hold. releaseCamera() stops the tracks itself once the
  // last holder lets go, so stopping them here would blind any other feature
  // sharing the same stream (hand tracking, the face gate).
  function stopCamera() { releaseCamera(); setCameraStatus("off"); setLocked(false); const c = overlayRef.current; c?.getContext("2d")?.clearRect(0,0,c.width,c.height); }
  async function startCamera() {
    if (cameraStatus === "on" || cameraStatus === "starting") return;
    setError(null); setCameraStatus("starting");
    let held = false;
    try {
      await holdCamera();
      held = true;
      // holdCamera() hands back the shared <video>, not the stream.
      const stream = cameraStream();
      if (!stream) throw new Error("Camera stream unavailable.");
      const video = videoRef.current; if (!video) throw new Error("Video element not ready.");
      video.srcObject = stream; await video.play(); setCameraStatus("on");
    } catch (e: any) { if (held) releaseCamera(); setError(e?.message || "Camera failed."); setCameraStatus("off"); }
  }
  useEffect(() => { if (open) void startCamera(); else stopCamera(); return () => { stopCamera(); }; }, [open]); // eslint-disable-line

  async function captureFrame(): Promise<string> {
    const video = videoRef.current; if (!video || video.readyState < 2) throw new Error("Camera not ready.");
    const w = Math.max(320, Math.min(640, video.videoWidth || 640)); const h = Math.round(w * ((video.videoHeight || 480) / (video.videoWidth || 640)));
    const c = document.createElement("canvas"); c.width = w; c.height = h; const ctx = c.getContext("2d"); if (!ctx) throw new Error("No canvas."); ctx.drawImage(video,0,0,w,h);
    return c.toDataURL("image/jpeg", 0.85);
  }
  async function doEnroll(append: boolean) {
    if (busyRef.current) return; setBusy("enroll"); setError(null);
    try {
      await startCamera(); await new Promise(r=>setTimeout(r, 500));
      const frames: string[] = []; for (let i=0;i<5;i++){ frames.push(await captureFrame()); await new Promise(r=>setTimeout(r,220)); }
      const res = await requestJson<FaceResult>("/face/enroll", { frames, append });
      if (!res.ok) throw new Error(res.error || "Enroll failed.");
      await fetchStatus();
    } catch (e:any) { setError(e?.message || "Enroll failed."); } finally { setBusy(null); }
  }
  async function doAuth() {
    if (busyRef.current) return; setBusy("auth"); setError(null);
    try {
      await startCamera(); await new Promise(r=>setTimeout(r, 300));
      const frames: string[] = []; for (let i=0;i<3;i++){ frames.push(await captureFrame()); await new Promise(r=>setTimeout(r,200)); }
      const res = await requestJson<FaceResult>("/face/auth", { frames });
      setFaceStatus((s)=>({...(s||{}), authenticated: !!res.authenticated, enrolled: res.enrolled ?? s?.enrolled, samples: res.samples ?? s?.samples }));
      if (!res.authenticated) setError(res.reason === "no_face_detected" ? "No face detected." : "Face not recognized.");
    } catch (e:any) { setError(e?.message || "Auth failed."); } finally { setBusy(null); }
  }
  async function doClear() { if (busyRef.current) return; setBusy("clear"); try { await requestJson("/face/reset", {}); await fetchStatus(); } catch(e:any){ setError(e?.message||"Reset failed."); } finally { setBusy(null);} }
  void allowControls; void doClear; void busy;

  // auto auth loop
  useEffect(() => {
    if (!open || !autoAuth) return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled || busyRef.current) return;
      const s = faceStatus;
      if (s?.authenticated) return;
      if (!s?.enrolled) { if (autoEnrollIfMissing) await doEnroll(false); return; }
      await doAuth();
    };
    const id = setInterval(() => { void tick(); }, 3500);
    void tick();
    return () => { cancelled = true; clearInterval(id); };
  }, [open, autoAuth, autoEnrollIfMissing, faceStatus?.authenticated, faceStatus?.enrolled]); // eslint-disable-line

  // simple face box overlay
  useEffect(() => {
    if (!open) return;
    let raf = 0; const detector = makeDetector();
    const draw = async () => {
      const v = videoRef.current; const c = overlayRef.current; if (v && c && v.readyState >= 2) {
        c.width = v.videoWidth || 640; c.height = v.videoHeight || 480; const ctx = c.getContext('2d');
        if (ctx) {
          ctx.clearRect(0,0,c.width,c.height);
          if (detector) {
            try { const faces = await detector.detect(v); const box = faces[0]?.boundingBox; if (box) { ctx.strokeStyle = faceStatus?.authenticated ? '#35ff9b' : '#67e8f9'; ctx.lineWidth = 2; ctx.strokeRect(box.x, box.y, box.width, box.height); setLocked(true);} else { setLocked(false);} } catch { /* ignore */ }
          }
        }
      }
      raf = requestAnimationFrame(() => { void draw(); });
    };
    raf = requestAnimationFrame(() => { void draw(); });
    return () => cancelAnimationFrame(raf);
  }, [open, faceStatus?.authenticated]);

  return (
    <div className={`corner-cam ${open ? "open" : "closed"}`}>
      <div className="corner-cam-head">
        <span className="corner-cam-title">VISUAL</span>
        <button type="button" className="corner-cam-toggle" onClick={() => setOpen((v) => !v)} style={{opacity:.55, background:"none", border:"none", color:"inherit", font:"inherit", cursor:"pointer"}}>{open ? "ON" : "OFF"}</button>
      </div>
      {open && <div className="corner-cam-body">
        <video ref={videoRef} className="corner-cam-video" autoPlay playsInline muted />
        <canvas ref={overlayRef} className="corner-cam-overlay" />
        <div className={`corner-cam-reticle${locked ? " locked" : ""}`} />
        <div className="corner-cam-caption">
          {error ? error : (faceStatus?.authenticated ? "OWNER VERIFIED" : faceStatus?.enrolled ? "FACE PROFILE READY" : "NO FACE ENROLLED")}
        </div>
        <div className="corner-cam-readout">
          {cameraStatus === "on" ? (locked ? "TARGET LOCKED" : "SCANNING") : (cameraStatus === "starting" ? "STARTING" : "OFFLINE")}
          {faceStatus?.enrolled ? ` · ${faceStatus.samples ?? 0} samples` : ""}
        </div>
        {!faceStatus?.enrolled && <div className="corner-cam-hint">Scan auto-started. Look at camera.</div>}
        {faceStatus?.enrolled && !faceStatus?.authenticated && <div className="corner-cam-hint">Verifying owner face...</div>}
      </div>}
    </div>
  );
}
