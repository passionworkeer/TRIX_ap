import React, { useEffect, useRef, useState, useCallback } from 'react';
import { ArrowLeft, FlipHorizontal2, Check, X, Sparkles, Send, ImageIcon } from 'lucide-react';
import { generatePath, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { IMAGES } from '../constants';
import { AppRoutes } from '../types';
import { useClawbotChannel } from '../contexts/ClawbotChannelContext';
import { useCamera } from '../hooks/useCamera';
import { useAuth } from '../contexts/AuthContext';
import { nativeDraftKey } from '../features/chat/utils/nativeDraftKey';
import { getErrorMessage } from '../utils/errorHandler';
import {
  PAIRING_REQUIRED_TOAST_MESSAGE,
  PAIRING_REQUIRED_TOAST_OPTIONS
} from '../utils/pairingToast';

type SnapshotRequest = { phase: 'upload' | 'send' };

const SNAPSHOT_ACTIONS = ['identify', 'extractText', 'generateStudyPoints', 'nextSteps'] as const;
type SnapshotActionKey = typeof SNAPSHOT_ACTIONS[number];

const Snapshot: React.FC = () => {
  const { user } = useAuth();
  const { isPaired } = useClawbotChannel();
  const scope = isPaired ? nativeDraftKey(user?.id) : null;
  return <SnapshotView key={JSON.stringify([user?.id, scope])} scope={scope} ownerId={user?.id} />;
};

const SnapshotView: React.FC<{ scope: string | null; ownerId?: string }> = ({ scope, ownerId }) => {
  const [isResult, setIsResult] = useState(false);
  const [useMockCamera, setUseMockCamera] = useState(false);
  const [selectedAction, setSelectedAction] = useState<SnapshotActionKey | null>(null);
  const [promptText, setPromptText] = useState('');
  const [phase, setPhase] = useState<SnapshotRequest['phase'] | null>(null);
  const uploading = phase !== null;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onCameraError = useCallback(() => setUseMockCamera(true), []);
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { isConnected, isPaired, uploadAttachment, sendMessage } = useClawbotChannel();
  const pending = useRef<SnapshotRequest | null>(null);
  useEffect(() => {
    // A disconnect may cancel an upload, but a submitted message might
    // already have been delivered. Wait for its acknowledgement before retry.
    if ((!isConnected || !isPaired) && pending.current?.phase === 'upload') {
      pending.current = null;
      setPhase(null);
    }
  }, [isConnected, isPaired]);
  useEffect(() => () => { pending.current = null; }, []);

  const {
    videoRef,
    status,
    isReady,
    capturedPhoto,
    startCamera,
    stopCamera,
    capture,
    switchCamera,
    clearPhoto,
    setExtPhoto,
    error: cameraError,
    isSupported: isCameraSupported,
  } = useCamera({
    facingMode: 'environment',
    onError: onCameraError,
  });

  const isScanning = status === 'capturing';
  const showPreview = !isResult && !useMockCamera && !capturedPhoto;
  useEffect(() => {
    if (!isCameraSupported || !showPreview) return;
    void startCamera();
    return stopCamera;
  }, [showPreview, isCameraSupported, startCamera, stopCamera]);

  const handleCapture = () => {
    if (capturedPhoto || isScanning) return;

    if (useMockCamera || !isReady) {
      toast.error(t('snapshot.cannotGetCamera'));
      return;
    }

    // Only the Blob is sent. Avoid encoding a second full-size JPEG as base64.
    capture({ includeDataUrl: false });
  };

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        const url = URL.createObjectURL(file);
        setExtPhoto({ url, blob: file, timestamp: Date.now() });
      }
      // Reset input value to allow selecting the same file again
      if (e.target) {
        e.target.value = '';
      }
    },
    [setExtPhoto]
  );

  const triggerFileUpload = () => {
    fileInputRef.current?.click();
  };

  const handleEnterResult = () => {
    if (!capturedPhoto?.blob) {
      toast.error(t('snapshot.takePhotoFirst'));
      return;
    }
    setIsResult(true);
  };

  const handleRetake = () => {
    if (pending.current?.phase === 'send') return;
    pending.current = null;
    setPhase(null);
    clearPhoto();
    setSelectedAction(null);
    setPromptText('');
    setIsResult(false);
  };

  const handleSelectAction = (key: SnapshotActionKey) => {
    setSelectedAction(key);
    setPromptText(t(`snapshot.prompts.${key}`));
  };

  const handleSendToClawbot = async () => {
    if (pending.current) return;
    if (!isConnected || !isPaired) {
      toast.error(PAIRING_REQUIRED_TOAST_MESSAGE, PAIRING_REQUIRED_TOAST_OPTIONS);
      navigate(AppRoutes.PAIRING);
      return;
    }
    if (!scope || nativeDraftKey(ownerId) !== scope) {
      // Another valid pairing may now be active. Never redirect that account
      // into a fresh pairing attempt or upload the previous user's capture.
      toast.error(t('snapshot.sessionChanged'));
      return;
    }
    if (!capturedPhoto?.blob) {
      toast.error(t('snapshot.noPhotoToUpload'));
      return;
    }

    if (!promptText.trim()) {
      toast.error(t('snapshot.selectActionFirst'));
      return;
    }

    const request: SnapshotRequest = { phase: 'upload' };
    pending.current = request;
    const current = () => pending.current === request && nativeDraftKey(ownerId) === scope;
    try {
      setPhase(request.phase);

      const mimeType = capturedPhoto.blob.type || 'image/jpeg';
      const extension = mimeType.includes('png') ? 'png' : 'jpg';
      const file = new File(
        [capturedPhoto.blob],
        `snapshot-${capturedPhoto.timestamp}.${extension}`,
        { type: mimeType }
      );

      const uploaded = await uploadAttachment(file, { kind: 'image', fileName: file.name });
      if (!current()) return;
      // Send only this capture. Never put media, prompts or pending actions
      // into router history, where a reload could replay them on another chat.
      request.phase = 'send';
      setPhase(request.phase);
      await sendMessage(promptText.trim(), 'mixed', uploaded.url, uploaded.mimeType,
        { originalName: uploaded.fileName, size: uploaded.size },
        [{
          uploadId: uploaded.attachmentId,
          kind: 'image',
          url: uploaded.url,
          mimeType: uploaded.mimeType,
          fileName: uploaded.fileName,
          size: uploaded.size,
          width: uploaded.width,
          height: uploaded.height,
        }],
      );
      if (!current()) return;

      navigate(generatePath(AppRoutes.CHAT_DETAIL, { friendId: 'clawbot' }), {
        state: {
          friendId: 'clawbot',
          name: 'TRIX Bot',
          avatar: IMAGES.WIZARD_BOY_LOGIN,
          isBot: true,
          source: 'snapshot',
        },
      });
    } catch (error: unknown) {
      if (current()) toast.error(getErrorMessage(error, t('snapshot.sendFailed')));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setPhase(null);
      }
    }
  };

  if (isResult) {
    return (
      <div className="relative h-screen w-full flex flex-col overflow-hidden bg-slate-950">
        <div className="flex items-center justify-between px-4 pt-12 pb-4 bg-black/30 backdrop-blur-md border-b border-white/10">
          <button
            type="button"
            onClick={handleRetake}
            disabled={phase === 'send'}
            className="ios-pressable ios-icon-button ios-secondary-button flex h-10 w-10 items-center justify-center text-white"
            aria-label={t('snapshot.backToCamera')}
          >
            <ArrowLeft size={22} />
          </button>
          <h1 className="text-white font-semibold text-lg">{t('snapshot.snapshotAnalysis')}</h1>
          <div className="w-10" />
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-8">
          <div className="ios-glass-surface mt-4 rounded-3xl border border-white/10 p-4">
            <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-black">
              {capturedPhoto?.url ? (
                <img
                  src={capturedPhoto.url}
                  alt="Snapshot"
                  className="w-full h-56 object-cover"
                />
              ) : (
                <div className="w-full h-56 bg-slate-800 flex items-center justify-center text-slate-400 text-sm">
                  {t('snapshot.noImage')}
                </div>
              )}
            </div>

            <div className="mt-4 flex items-center gap-2 text-cyan-300 text-sm">
              <Sparkles size={14} />
              {t('snapshot.promptHint')}
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2">
              {SNAPSHOT_ACTIONS.map(action => (
                <button
                  type="button"
                  key={action}
                  disabled={uploading}
                  onClick={() => handleSelectAction(action)}
                  className={`ios-pressable px-3 py-2 rounded-xl text-sm border transition-colors ${
                    selectedAction === action
                      ? 'bg-cyan-500 text-white border-cyan-400'
                      : 'ios-secondary-button text-white border-white/20'
                  }`}
                >
                  {t(`snapshot.${action}`)}
                </button>
              ))}
            </div>

            <div className="mt-4">
              <p className="text-xs text-slate-300 mb-2">{t('snapshot.prompt')}</p>
              <textarea
                value={promptText}
                disabled={uploading}
                onChange={(event) => setPromptText(event.target.value)}
                placeholder={t('snapshot.promptPlaceholder')}
                className="w-full min-h-[120px] rounded-xl bg-black/30 border border-white/15 text-white text-sm px-3 py-2 outline-none focus:border-cyan-400"
              />
            </div>

            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={handleRetake}
                disabled={phase === 'send'}
                className="ios-pressable ios-secondary-button flex-1 rounded-xl border border-white/20 px-4 py-3 text-white"
              >
                {t('snapshot.retake')}
              </button>
              <button
                type="button"
                onClick={handleSendToClawbot}
                disabled={uploading || !promptText.trim()}
                className="ios-pressable ios-primary-button flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-3 text-white disabled:cursor-not-allowed disabled:opacity-60"
              >
                {uploading ? (
                  <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Send size={16} />
                )}
                {t('snapshot.sendToClawbot')}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-screen w-full overflow-hidden flex flex-col bg-black">
      {showPreview && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className="absolute inset-0 w-full h-full object-cover z-0"
        />
      )}
      {(!showPreview || !isReady) && (
        <div className="absolute inset-0 z-0">
          <div
            className="w-full h-full bg-cover bg-center opacity-80"
            style={{ backgroundImage: `url(${IMAGES.MUG_SNAPSHOT})` }}
          />
        </div>
      )}

      <div className="relative z-10 flex flex-col h-full justify-between pt-12 pb-24 px-4">
        <header className="mx-2 bg-black/20 backdrop-blur-md rounded-full px-4 py-3 flex items-center justify-between border border-white/20">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="ios-pressable ios-icon-button ios-secondary-button flex h-10 w-10 items-center justify-center text-white"
          >
            <ArrowLeft size={24} />
          </button>

          <div className="flex items-center gap-2">
            <h1 className="text-white text-xl font-bold">{t('snapshot.title')}</h1>
            {!useMockCamera && isReady && (
              <div className="flex items-center gap-1 bg-green-500/30 px-2 py-1 rounded-full">
                <div className="w-2 h-2 bg-green-400 rounded-full animate-pulse" />
                <span className="text-xs text-green-100">{t('snapshot.realTime')}</span>
              </div>
            )}
            {useMockCamera && (
              <div className="flex items-center gap-1 bg-yellow-500/30 px-2 py-1 rounded-full">
                <span className="text-xs text-yellow-100">{t('snapshot.demo')}</span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={switchCamera}
            aria-label={t('snapshot.switchCamera')}
            disabled={!showPreview || !isReady}
            className="ios-pressable ios-icon-button ios-secondary-button flex h-10 w-10 items-center justify-center text-white disabled:opacity-50"
          >
            <FlipHorizontal2 size={24} />
          </button>
        </header>

        {cameraError && (
          <div className="mx-4 mt-4 bg-red-500/20 backdrop-blur-md border border-red-500/30 rounded-2xl px-4 py-3">
            <p className="text-red-100 text-sm text-center">{t('snapshot.cannotGetCamera')}</p>
            <p className="text-red-200 text-xs text-center mt-1">{t('snapshot.switchedToDemo')}</p>
          </div>
        )}

        <div className="flex-1 flex flex-col items-center justify-center relative">
          {capturedPhoto && (
            <div className="absolute inset-4 z-20 bg-black/90 backdrop-blur-xl rounded-3xl flex flex-col items-center justify-center p-6 border border-white/20">
              <img
                src={capturedPhoto.url}
                alt="Captured"
                className="max-w-full max-h-[60vh] rounded-2xl shadow-2xl"
              />
              <div className="flex gap-4 mt-6">
                <button
                  type="button"
                  onClick={handleRetake}
                  className="ios-pressable ios-secondary-button flex items-center gap-2 rounded-full px-6 py-3 text-white transition-colors"
                >
                  <X size={20} />
                  <span>{t('snapshot.retake')}</span>
                </button>
                <button
                  type="button"
                  onClick={handleEnterResult}
                  className="ios-pressable ios-primary-button flex items-center gap-2 rounded-full px-6 py-3 text-white transition-colors"
                >
                  <Check size={20} />
                  <span>{t('snapshot.confirmAnalysis')}</span>
                </button>
              </div>
            </div>
          )}

          <div className="relative w-64 h-64 border-2 border-white/0">
            <div className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-white rounded-tl-lg" />
            <div className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-white rounded-tr-lg" />
            <div className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-white rounded-bl-lg" />
            <div className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-white rounded-br-lg" />

            {isScanning && (
              <div className="absolute inset-0 flex flex-col items-center justify-center overflow-hidden">
                <div className="w-full h-1 bg-cyan-400/80 shadow-[0_0_15px_#22d3ee] animate-scan absolute top-0" />
                <div className="absolute inset-0 bg-cyan-500/10 animate-pulse" />
              </div>
            )}

            {!isScanning && !capturedPhoto && (
              <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1.5 h-1.5 bg-white rounded-full shadow-[0_0_10px_white]" />
            )}
          </div>

          <div
            onClick={capturedPhoto ? undefined : handleCapture}
            className={`ios-pressable mt-8 rounded-full border border-white/20 bg-black/40 px-6 py-2 flex items-center gap-2 backdrop-blur-md ${
              capturedPhoto ? '' : 'cursor-pointer hover:bg-black/60'
            } transition-colors`}
          >
            <div className={`w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee] ${isScanning ? 'animate-ping' : ''}`} />
            <p className="text-white text-sm font-medium tracking-wider">
              {isScanning ? t('snapshot.capturing') : capturedPhoto ? t('snapshot.photoReady') : t('snapshot.takePhoto')}
            </p>
          </div>
        </div>

        <div className="grid w-full grid-cols-[1fr_auto_1fr] items-center gap-4 mb-8 px-4">
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileChange}
            accept="image/*"
            className="hidden"
          />

          <div className="flex justify-start">
            <button
              type="button"
              onClick={triggerFileUpload}
              disabled={!!capturedPhoto}
              className="ios-pressable ios-secondary-button flex h-12 w-12 items-center justify-center rounded-full border border-white/20 text-white disabled:cursor-not-allowed disabled:opacity-50"
              title={t('snapshot.uploadImage')}
              aria-label={t('snapshot.uploadImage')}
              data-testid="snapshot-upload-button"
            >
              <ImageIcon size={22} />
            </button>
          </div>

          <div className="flex justify-center">
            <button
              type="button"
              onClick={capturedPhoto ? undefined : handleCapture}
              disabled={!!capturedPhoto || isScanning}
              className="ios-pressable relative group cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={capturedPhoto ? t('snapshot.photoReady') : t('snapshot.takePhoto')}
              data-testid="snapshot-capture-button"
            >
              <div className="absolute inset-0 rounded-full bg-cyan-500 blur-xl opacity-40 group-hover:opacity-60 transition-opacity" />
              <div className="relative w-20 h-20 rounded-full bg-white/20 backdrop-blur-md border-4 border-white/60 flex items-center justify-center">
                {capturedPhoto ? (
                  <Check className="w-10 h-10 text-green-400" />
                ) : (
                  <div className="w-14 h-14 rounded-full bg-gradient-to-tr from-cyan-400 to-cyan-200" />
                )}
              </div>
            </button>
          </div>

          <div className="flex justify-end">
            <div className="h-12 w-12" aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>
  );
};

export default Snapshot;
