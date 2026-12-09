import React, { useRef, useEffect, useState, useCallback } from 'react';
import { RotateCcw, Pen, Type, Check } from 'lucide-react';
import { typedSignatureDataUrl } from '@/lib/typedSignature';

interface SignaturePadProps {
  onSave: (dataUrl: string) => void;
  onClear?: () => void;
  width?: number;
  height?: number;
}

export default function SignaturePad({ onSave, onClear, width = 520, height = 180 }: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const isDrawing = useRef(false);
  const [hasSignature, setHasSignature] = useState(false);
  // Every signing screen offers both: sign with a finger or mouse, or type a name.
  const [mode, setMode] = useState<'draw' | 'type'>('draw');
  const [typedName, setTypedName] = useState('');
  const [typedCaptured, setTypedCaptured] = useState(false);

  const getCtx = () => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    return ctx;
  };

  const getPos = (e: React.MouseEvent | React.TouchEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    if ('touches' in e) {
      return {
        x: (e.touches[0].clientX - rect.left) * scaleX,
        y: (e.touches[0].clientY - rect.top) * scaleY,
      };
    }
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const startDraw = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    isDrawing.current = true;
    const ctx = getCtx();
    if (!ctx) return;
    const { x, y } = getPos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const draw = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    if (!isDrawing.current) return;
    const ctx = getCtx();
    if (!ctx) return;
    const { x, y } = getPos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
    setHasSignature(true);
  };

  const stopDraw = () => {
    if (isDrawing.current) {
      isDrawing.current = false;
      // Auto-capture the signature after every stroke so the caller always
      // has the latest data — no separate "Accept & Sign" tap required.
      const canvas = canvasRef.current;
      if (canvas && hasSignature) {
        onSave(canvas.toDataURL('image/png'));
      }
    }
  };

  const handleClear = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasSignature(false);
    onClear?.();
  };

  // Switching tabs drops whatever was captured, so a drawn signature can never be submitted
  // while the screen is showing the typed tab (or the other way round).
  const switchMode = (next: 'draw' | 'type') => {
    if (next === mode) return;
    setHasSignature(false);
    setTypedName('');
    setTypedCaptured(false);
    onClear?.();
    setMode(next);
  };

  const handleTypedChange = (value: string) => {
    setTypedName(value);
    if (typedCaptured) {
      setTypedCaptured(false);
      onClear?.();
    }
  };

  const handleUseTyped = () => {
    const dataUrl = typedSignatureDataUrl(typedName);
    if (!dataUrl) return;
    onSave(dataUrl);
    setTypedCaptured(true);
  };

  const tabClass = (active: boolean) =>
    `flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border ${
      active ? 'bg-[#1e3a5f] text-white border-[#1e3a5f]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
    }`;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => switchMode('draw')} className={tabClass(mode === 'draw')}>
          <Pen size={14} />
          Draw
        </button>
        <button type="button" onClick={() => switchMode('type')} className={tabClass(mode === 'type')}>
          <Type size={14} />
          Type
        </button>
      </div>
      {mode === 'type' ? (
        <div className="space-y-2">
          <input
            type="text"
            value={typedName}
            onChange={(e) => handleTypedChange(e.target.value)}
            placeholder="Type your full name"
            autoComplete="off"
            className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg text-base focus:outline-none focus:border-[#1e3a5f]"
          />
          <div className="flex items-center justify-center border-2 border-gray-300 rounded-lg bg-white min-h-[96px] px-3 overflow-hidden">
            <span
              className="text-center text-[#1e3a5f] break-words"
              style={{ fontFamily: 'Georgia, serif', fontStyle: 'italic', fontSize: typedName.length > 24 ? 26 : 38 }}
            >
              {typedName.trim() || <span className="text-gray-300 not-italic text-sm">Your typed signature appears here</span>}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleUseTyped}
              disabled={!typedName.trim() || typedCaptured}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-[#1e3a5f] text-white rounded-lg hover:bg-[#152d4a] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Check size={14} />
              Use this signature
            </button>
            {typedCaptured && <span className="text-sm text-green-700">Signature ready</span>}
          </div>
        </div>
      ) : (
      <>
      <div className="relative border-2 border-gray-300 rounded-lg overflow-hidden bg-white" style={{ touchAction: 'none' }}>
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          className="w-full cursor-crosshair block"
          onMouseDown={startDraw}
          onMouseMove={draw}
          onMouseUp={stopDraw}
          onMouseLeave={stopDraw}
          onTouchStart={startDraw}
          onTouchMove={draw}
          onTouchEnd={stopDraw}
        />
        {/* Signature line guide */}
        <div className="absolute bottom-8 left-6 right-6 border-b border-dashed border-gray-300 pointer-events-none" />
        <p className="absolute bottom-2 left-6 text-xs text-gray-400 pointer-events-none">Sign above</p>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={handleClear}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50"
        >
          <RotateCcw size={14} />
          Clear
        </button>
      </div>
      </>
      )}
    </div>
  );
}
