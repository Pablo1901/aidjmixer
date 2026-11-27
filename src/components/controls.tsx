import { useEffect, useState } from 'react';

interface NumberInputProps {
  value: number | null;
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  label?: string;
  className?: string;
  disabled?: boolean;
}

/** Number field that only commits on blur/Enter so typing never fights the plan. */
export function NumberInput({
  value,
  onChange,
  min,
  max,
  step = 1,
  placeholder,
  label,
  className,
  disabled,
}: NumberInputProps) {
  const [draft, setDraft] = useState(value === null ? '' : String(value));

  useEffect(() => {
    setDraft(value === null ? '' : String(value));
  }, [value]);

  const commit = () => {
    const text = draft.trim();
    if (!text) {
      onChange(null);
      setDraft(value === null ? '' : String(value));
      return;
    }
    const parsed = Number(text.replace(',', '.'));
    if (!Number.isFinite(parsed)) {
      setDraft(value === null ? '' : String(value));
      return;
    }
    let next = parsed;
    if (min !== undefined) next = Math.max(min, next);
    if (max !== undefined) next = Math.min(max, next);
    next = Math.round(next * 1000) / 1000;
    onChange(next);
    setDraft(String(next));
  };

  return (
    <input
      className={`num-input ${className ?? ''}`}
      type="text"
      inputMode="decimal"
      value={draft}
      aria-label={label}
      placeholder={placeholder}
      step={step}
      min={min}
      max={max}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur();
        }
        if (event.key === 'Escape') {
          setDraft(value === null ? '' : String(value));
          event.currentTarget.blur();
        }
      }}
    />
  );
}

export function parseClockInput(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':').map((part) => Number(part));
    if (parts.some((part) => !Number.isFinite(part))) return null;
    return parts.reduce((total, part) => total * 60 + part, 0);
  }
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) ? seconds : null;
}

export function clockInput(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface LengthInputProps {
  value: number | null;
  onChange: (value: number | null) => void;
  placeholder: string;
  disabled?: boolean;
}

export function LengthInput({ value, onChange, placeholder, disabled }: LengthInputProps) {
  const [draft, setDraft] = useState(clockInput(value));

  useEffect(() => {
    setDraft(clockInput(value));
  }, [value]);

  const commit = () => {
    const next = parseClockInput(draft);
    if (next === null) {
      setDraft(clockInput(value));
      return;
    }
    onChange(Math.max(30, Math.min(4 * 3600, next)));
  };

  return (
    <input
      className="num-input length-input"
      type="text"
      inputMode="numeric"
      value={draft}
      placeholder={placeholder}
      aria-label="Mix length in minutes and seconds"
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(clockInput(value));
          event.currentTarget.blur();
        }
      }}
    />
  );
}
