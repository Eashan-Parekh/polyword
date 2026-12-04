import type { LetterResult } from '../../shared/feedback.ts';

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

interface Props {
  letters: Map<string, LetterResult>;
  disabled: boolean;
  onPress: (key: string) => void;
}

export function Keyboard({ letters, disabled, onPress }: Props) {
  const key = (value: string, label: string, className: string) => (
    <button
      key={value}
      className={`key ${className}`}
      disabled={disabled}
      onClick={() => onPress(value)}
      aria-label={value === 'Backspace' ? 'Backspace' : undefined}
    >
      {label}
    </button>
  );
  return (
    <div className="keyboard">
      {ROWS.map((row, i) => (
        <div className="key-row" key={row}>
          {i === 2 && key('Enter', 'Enter', 'wide')}
          {[...row].map((c) => key(c, c, letters.get(c) ?? ''))}
          {i === 2 && key('Backspace', '⌫', 'wide')}
        </div>
      ))}
    </div>
  );
}
