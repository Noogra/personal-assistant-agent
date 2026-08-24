// Stroke icons for the tab bar and buttons — hand-drawn 24-unit paths in the
// Lucide style, currentColor so the active state tints them.

const base = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

export function HomeIcon() {
  return (
    <svg {...base} aria-hidden>
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 9.5V21h14V9.5" />
      <path d="M9.5 21v-6h5v6" />
    </svg>
  );
}

export function ReceiptIcon() {
  return (
    <svg {...base} aria-hidden>
      <path d="M6 2.5h12V21l-2-1.4L14 21l-2-1.4L10 21l-2-1.4L6 21V2.5z" />
      <path d="M9 7.5h6M9 11h6M9 14.5h3.5" />
    </svg>
  );
}

export function BanknoteIcon() {
  return (
    <svg {...base} aria-hidden>
      <rect x="2.5" y="6" width="19" height="12" rx="2" />
      <circle cx="12" cy="12" r="2.4" />
      <path d="M6 12h.01M18 12h.01" />
    </svg>
  );
}

export function ChartIcon() {
  return (
    <svg {...base} aria-hidden>
      <path d="M4 21V10" />
      <path d="M12 21V4" />
      <path d="M20 21v-7" />
    </svg>
  );
}

export function SlidersIcon() {
  return (
    <svg {...base} aria-hidden>
      <path d="M3 7h8M17.5 7H21" />
      <circle cx="14.5" cy="7" r="2.4" />
      <path d="M3 17h4.5M13 17h8" />
      <circle cx="10" cy="17" r="2.4" />
    </svg>
  );
}

export function PlusIcon() {
  return (
    <svg {...base} strokeWidth={2.2} aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
