import { useEffect, useRef, useState } from "react";
import { BrowserMultiFormatReader, type IScannerControls } from "@zxing/browser";
import { Camera, CameraOff, ImageUp } from "lucide-react";

interface CameraScannerProps {
  onDecoded: (text: string) => void;
  compact?: boolean;
}

export function CameraScanner({ onDecoded, compact = false }: CameraScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const lastSeenRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const [active, setActive] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");

  const stopCamera = () => {
    controlsRef.current?.stop();
    controlsRef.current = null;
    BrowserMultiFormatReader.releaseAllStreams();
    setActive(false);
  };

  useEffect(() => {
    return () => {
      controlsRef.current?.stop();
      BrowserMultiFormatReader.releaseAllStreams();
    };
  }, []);

  const handleScanText = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const now = Date.now();
    // Prevent flooding the candidate queue with duplicate frames of the same bag within 1.8s
    if (lastSeenRef.current.text === trimmed && now - lastSeenRef.current.at < 1800) {
      return;
    }
    lastSeenRef.current = { text: trimmed, at: now };
    onDecoded(trimmed);
  };

  const startCamera = async (deviceId?: string) => {
    setErrorMsg("");
    if (typeof window !== "undefined" && !window.isSecureContext) {
      setErrorMsg("摄像头扫码需要 HTTPS 或本机回环 (localhost / 127.0.0.1) 安全上下文。请改用 USB/蓝牙扫码枪或手动输入 C 编号。");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMsg("当前浏览器不支持摄像头访问，请使用扫码枪或手动输入。");
      return;
    }
    try {
      stopCamera();
      const reader = new BrowserMultiFormatReader();
      const inputs = await BrowserMultiFormatReader.listVideoInputDevices();
      setDevices(inputs);
      const chosenId = deviceId || selectedDeviceId || undefined;
      if (!chosenId && inputs.length > 0) {
        const back = inputs.find((d) => /back|rear|environment|后置/i.test(d.label));
        if (back) setSelectedDeviceId(back.deviceId);
      }
      setActive(true);
      await new Promise((r) => setTimeout(r, 30));
      if (!videoRef.current) return;
      const constraints: MediaStreamConstraints = chosenId
        ? { video: { deviceId: { exact: chosenId } } }
        : { video: { facingMode: { ideal: "environment" } } };
      controlsRef.current = await reader.decodeFromConstraints(
        constraints,
        videoRef.current,
        (result) => {
          if (result) {
            handleScanText(result.getText());
          }
        },
      );
    } catch (err) {
      stopCamera();
      const msg = err instanceof Error ? err.message : String(err);
      if (/Permission|NotAllowed|denied/i.test(msg)) {
        setErrorMsg("摄像头权限已被拒绝。请在浏览器地址栏允许权限，或直接使用上方扫码框输入 C 编号。");
      } else if (/NotFound|Requested device not found/i.test(msg)) {
        setErrorMsg("未检测到可用摄像头设备。可使用 USB/蓝牙扫码枪或上传标签图片识别。");
      } else {
        setErrorMsg(`无法开启摄像头：${msg}`);
      }
    }
  };

  const handleImageUpload = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg("");
    const url = URL.createObjectURL(file);
    try {
      const reader = new BrowserMultiFormatReader();
      const result = await reader.decodeFromImageUrl(url);
      handleScanText(result.getText());
    } catch {
      setErrorMsg("未能从该图片中识别出条码或二维码，请确认标签清晰或手动输入 C 编号。");
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
        {!active ? (
          <button
            type="button"
            id="btn-start-camera"
            className="btn btn-sm"
            onClick={() => startCamera()}
          >
            <Camera size={14} />
            开启摄像头扫码
          </button>
        ) : (
          <button
            type="button"
            id="btn-stop-camera"
            className="btn btn-danger btn-sm"
            onClick={stopCamera}
          >
            <CameraOff size={14} />
            关闭摄像头
          </button>
        )}

        <label className="btn btn-sm" style={{ cursor: "pointer" }}>
          <ImageUp size={14} />
          图片识别标签
          <input
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={(e) => {
              void handleImageUpload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>

        {active && devices.length > 1 && (
          <select
            className="select input-sm"
            style={{ width: "auto", maxWidth: "200px" }}
            value={selectedDeviceId}
            onChange={(e) => {
              setSelectedDeviceId(e.target.value);
              void startCamera(e.target.value);
            }}
          >
            {devices.map((d, idx) => (
              <option key={d.deviceId || idx} value={d.deviceId}>
                {d.label || `摄像头 ${idx + 1}`}
              </option>
            ))}
          </select>
        )}
      </div>

      {errorMsg && (
        <div className="banner banner-warning" role="alert">
          <span>{errorMsg}</span>
        </div>
      )}

      {active && (
        <div
          style={{
            position: "relative",
            borderRadius: "var(--radius-md)",
            overflow: "hidden",
            border: "1px solid var(--border-strong)",
            background: "#111615",
            maxHeight: compact ? "200px" : "260px",
          }}
        >
          <video
            ref={videoRef}
            muted
            playsInline
            style={{ width: "100%", height: compact ? "200px" : "260px", objectFit: "cover", display: "block" }}
          />
          <div
            style={{
              position: "absolute",
              inset: "18% 15%",
              border: "2px solid rgba(167, 219, 210, 0.85)",
              borderRadius: "6px",
              pointerEvents: "none",
            }}
          />
        </div>
      )}
    </div>
  );
}
