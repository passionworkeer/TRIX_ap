import { useState, useRef, useCallback, useEffect } from 'react';

/**
 * 相机状态
 */
export type CameraStatus = 
  | 'idle'        // 空闲
  | 'requesting'  // 请求权限中
  | 'ready'       // 准备就绪
  | 'capturing'   // 拍照中
  | 'error';      // 错误

/**
 * 相机配置
 */
interface UseCameraOptions {
  facingMode?: 'user' | 'environment';  // 前置/后置摄像头
  width?: number;                        // 视频宽度
  height?: number;                       // 视频高度
  onCapture?: (imageUrl: string, blob: Blob) => void;  // 拍照回调
  onError?: (error: string) => void;     // 错误回调
}

/**
 * 拍照结果
 */
export interface CapturedPhoto {
  url: string;       // Object URL
  blob: Blob;        // Blob 对象
  timestamp: number; // 时间戳
}

/**
 * 相机 Hook
 * 
 * 使用 MediaDevices API 实现相机功能
 * 
 * @example
 * ```tsx
 * const { 
 *   videoRef, 
 *   isReady, 
 *   capturedPhoto,
 *   startCamera, 
 *   capture,
 *   stopCamera
 * } = useCamera({
 *   facingMode: 'environment',
 *   onCapture: (url, blob) => console.log('照片已拍摄', url)
 * });
 * 
 * // JSX
 * <video ref={videoRef} autoPlay playsInline />
 * ```
 */
export function useCamera(options: UseCameraOptions = {}) {
  const {
    facingMode = 'environment',
    width = 1920,
    height = 1080,
    onCapture,
    onError,
  } = options;

  const [status, setStatus] = useState<CameraStatus>('idle');
  const [isSupported, setIsSupported] = useState(false);
  const [error, setError] = useState<string>('');
  const [capturedPhoto, setCapturedPhoto] = useState<CapturedPhoto | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const direction = useRef(facingMode);
  const generation = useRef(0);
  const photo = useRef<CapturedPhoto | null>(null);

  useEffect(() => {
    direction.current = facingMode;
  }, [facingMode]);

  useEffect(() => {
    const supported = typeof navigator.mediaDevices?.getUserMedia === 'function';
    setIsSupported(supported);
    if (!supported) {
      const message = '当前浏览器不支持相机功能';
      setError(message);
      onError?.(message);
    }
  }, [onError]);

  // Releasing an old session must also invalidate pending permission requests,
  // play() promises and canvas encodes which cannot be cancelled directly.
  const release = useCallback(() => {
    generation.current += 1;
    const stream = streamRef.current;
    streamRef.current = null;
    stream?.getTracks().forEach(track => track.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const replacePhoto = useCallback((next: CapturedPhoto | null) => {
    const previous = photo.current;
    if (previous && previous.url !== next?.url) URL.revokeObjectURL(previous.url);
    photo.current = next;
    setCapturedPhoto(next);
  }, []);

  useEffect(() => () => {
    release();
    if (photo.current) URL.revokeObjectURL(photo.current.url);
    photo.current = null;
  }, [release]);

  const stopCamera = useCallback(() => {
    release();
    setStatus('idle');
  }, [release]);

  const startCamera = useCallback(async () => {
    if (!isSupported) {
      const message = '相机不可用';
      setError(message);
      onError?.(message);
      return;
    }

    release();
    const request = generation.current;
    setStatus('requesting');
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: direction.current,
          width: { ideal: width },
          height: { ideal: height },
        },
        audio: false,
      });
      const video = videoRef.current;
      if (generation.current !== request || !video) {
        stream.getTracks().forEach(track => track.stop());
        if (generation.current === request) setStatus('idle');
        return;
      }
      streamRef.current = stream;
      video.srcObject = stream;
      await video.play();
      if (generation.current !== request) return;
      if (videoRef.current !== video) {
        stopCamera();
        return;
      }
      setStatus('ready');
    } catch (err) {
      if (generation.current !== request) return;
      release();
      let errMsg = '启动相机失败';
      if (err instanceof Error) {
        if (err.name === 'NotAllowedError') {
          errMsg = '相机权限被拒绝';
        } else if (err.name === 'NotFoundError') {
          errMsg = '未找到相机设备';
        } else if (err.name === 'NotReadableError') {
          errMsg = '相机被其他应用占用';
        } else {
          errMsg = `相机错误: ${err.message}`;
        }
      }
      setError(errMsg);
      setStatus('error');
      onError?.(errMsg);
    }
  }, [isSupported, width, height, onError, release, stopCamera]);

  const switchCamera = useCallback(() => {
    direction.current = direction.current === 'environment' ? 'user' : 'environment';
    return startCamera();
  }, [startCamera]);

  // 拍照
  const capture = useCallback(({ includeDataUrl = true } = {}) => {
    if (!videoRef.current || status !== 'ready') {
      const errMsg = '相机未就绪';
      setError(errMsg);
      onError?.(errMsg);
      return null;
    }

    const request = ++generation.current;
    setStatus('capturing');

    try {
      // 创建 canvas (如果不存在)
      if (!canvasRef.current) {
        canvasRef.current = document.createElement('canvas');
      }

      const video = videoRef.current;
      const canvas = canvasRef.current;

      // 设置 canvas 尺寸为视频实际尺寸
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      // 绘制当前帧
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('无法获取 Canvas 上下文');
      }

      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      // 转换成 Blob
      canvas.toBlob((blob) => {
        if (generation.current !== request) return;
        if (!blob) {
          const errMsg = '生成照片失败';
          setError(errMsg);
          setStatus('ready');
          onError?.(errMsg);
          return;
        }

        const url = URL.createObjectURL(blob);
        const photo: CapturedPhoto = {
          url,
          blob,
          timestamp: Date.now(),
        };

        replacePhoto(photo);
        setStatus('ready');
        onCapture?.(url, blob);
      }, 'image/jpeg', 0.9);

      return includeDataUrl ? canvas.toDataURL('image/jpeg', 0.9) : null;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '拍照失败';
      setError(errMsg);
      setStatus('ready');
      onError?.(errMsg);
      return null;
    }
  }, [status, onCapture, onError, replacePhoto]);

  const clearPhoto = useCallback(() => {
    replacePhoto(null);
  }, [replacePhoto]);

  // Ownership of the supplied object URL transfers to the hook.
  const setExtPhoto = useCallback((next: CapturedPhoto) => {
    stopCamera();
    replacePhoto(next);
  }, [replacePhoto, stopCamera]);

  return {
    videoRef,
    status,
    isReady: status === 'ready',
    isSupported,
    error,
    capturedPhoto,
    startCamera,
    stopCamera,
    capture,
    clearPhoto,
    setExtPhoto,
    switchCamera,
  };
}
