import React, { useRef, useEffect, useState, useCallback } from 'react';
import { RotateCcw, Check, Pen, Type } from 'lucide-react';
import { typedSignatureDataUrl } from '@/lib/typedSignature';

interface SignaturePadProps {
  onSave: (dataUrl: string) => void;
  onClear?: () => void;
  width?: number;
  height?: number;
}

export function SignaturePad({ onSave, onClear, width = 500, height = 180 }: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const isDrawing = useRef(false);
  const [hasDrawn, setHasDrawn] = useState(false);
  // Every signing screen offers both: sign with a finger or mouse, or type a name.
  const [mode, setMode] = useState<'draw' | 'type'>('draw');
  const [typedName, setTypedName] = useState('');

  const getPos =(e: MouseEvent | TouchEvent, canvas: HTMLCanvasElement) => {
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
      x: ((e as MouseEvent).clientX - rect.left) * scaleX,
      y: ((e as MouseEvent).clientY - rect.top) * scaleY,
    };
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#1e3a8a';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const startDraw = (e: MouseEvent | TouchEvent) => {
      e.preventDefault();
      isDrawing.current = true;
      const pos = getPos(e, canvas);
      ctx.beginPath();
      ctx.moveTo(pos.x, pos.y);
    };

    const draw = (e: MouseEvent | TouchEvent) => {
      e.preventDefault();
      if (!isDrawing.current) return;
      const pos = getPos(e, canvas);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
      setHasDrawn(true);
    };

    const stopDraw = () => {
      isDrawing.current = false;
    };

    canvas.addEventListener('mousedown', startDraw);
    canvas.addEventListener('mousemove', draw);
    canvas.addEventListener('mouseup', stopDraw);
    canvas.addEventListener('mouseleave', stopDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    canvas.addEventListener('touchmove', draw, { passive: false });
    canvas.addEventListener('touchend', stopDraw);

    return () => {
      canvas.removeEventListener('mousedown', startDraw);
      canvas.removeEventListener('mousemove', draw);
      canvas.removeEventListener('mouseup', stopDraw);
      canvas.removeEventListener('mouseleave', stopDraw);
      canvas.removeEventListener('touchstart', startDraw);
      canvas.removeEventListener('touchmove', draw);
      canvas.removeEventListener('touchend', stopDraw);
    };
  }, []);

  const handleClear = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setHasDrawn(false);
    onClear?.();
  }, [onClear]);

  const handleSave = useCallback(() => {
    if (mode === 'type') {
      const typed = typedSignatureDataUrl(typedName);
      if (typed) onSave(typed);
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    onSave(canvas.toDataURL('image/png'));
  }, [onSave, mode, typedName]);

  // Switching tabs drops whatever was entered on the other one, so a drawing can never be saved
  // while the typed tab is showing (or the other way round).
  const switchMode = (next: 'draw' | 'type') => {
    if (next === mode) return;
    handleClear();
    setTypedName('');
    setMode(next);
  };

  const handleClearCurrent = () => {
    if (mode === 'type') {
      setTypedName('');
      onClear?.();
      return;
    }
    handleClear();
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
      {mode === 'type' && (
        <div className="space-y-2">
          <input
            type="text"
            value={typedName}
            onChange={(e) => setTypedName(e.target.value)}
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
        </div>
      )}
      {/* Kept mounted (just hidden) on the Type tab: the drawing listeners attach once, on mount. */}
      <div className={`border-2 border-dashed border-gray-300 rounded-lg overflow-hidden bg-white cursor-crosshair${mode === 'type' ? ' hidden' : ''}`}>
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          className="w-full touch-none"
          style={{ display: 'block' }}
        />
      </div>
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={handleClearCurrent}
          className="flex items-center gap-1 px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
        >
          <RotateCcw size={14} />
          Clear
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={mode === 'type' ? !typedName.trim() : !hasDrawn}
          className="flex items-center gap-1 px-4 py-1.5 text-sm bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          <Check size={14} />
          Save Signature
        </button>
      </div>
    </div>
  );
}
