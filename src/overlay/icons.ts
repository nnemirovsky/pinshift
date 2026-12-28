// Stroke icons on a 24 grid. Markup written here, never page or reviewer text.
// `mark` is the logo, the one filled shape: a pin cut across, its top half shifted (docs/img/logo.svg).

export const ICONS = {
  comment: '<path d="M5 5h14v10h-9l-4 4v-4H5z"/>',
  tweak: '<path d="M4 8h8M18 8h2M4 16h2M12 16h8"/><circle cx="15" cy="8" r="2.5"/><circle cx="9" cy="16" r="2.5"/>',
  move: '<path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
  region: '<rect x="4.5" y="4.5" width="15" height="15" stroke-dasharray="3 3"/>',
  screen: '<path d="M4 9V5h4M16 5h4v4M20 15v4h-4M8 19H4v-4"/><path d="M9 10.500h6M9 13.500h4"/>',
  browse: '<path d="M6 4l12 7-5.2 1.5L11 18z"/>',
  notes: '<path d="M9 7h10M9 12h10M9 17h10M5 7h.01M5 12h.01M5 17h.01"/>',
  send: '<path d="M5 12l14-7-5 14-2.5-5.5z"/>',
  hide: '<path d="M4 4l16 16M9.6 9.7a3.4 3.4 0 0 0 4.700 4.700M6.700 6.800C4.800 8 3.400 9.900 2.600 12c1.500 3.800 5.100 6.500 9.400 6.500 1.500 0 2.900-.3 4.200-.9M10.300 5.700c.5-.1 1.100-.2 1.700-.2 4.300 0 7.900 2.700 9.400 6.500-.5 1.200-1.100 2.300-2 3.200"/>',
  mark: '<path fill="currentColor" stroke="none" d="M9.750 2.250h7.500a6 6 0 0 1 6 6v2.625H3.750V8.250a6 6 0 0 1 6-6Z"/><path fill="currentColor" stroke="none" d="M.750 13.125h19.500v2.625a6 6 0 0 1-6 6H1.875A1.125 1.125 0 0 1 .750 20.625Z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  checks: '<path d="M2.5 12.5l4 4L15 8M11.5 16.5l1 1 9-9.5"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  camera: '<rect x="3.5" y="7" width="17" height="12" rx="2"/><circle cx="12" cy="13" r="3"/><path d="M9 7l1.5-2.5h3L15 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  out: '<path d="M10 5H5v14h14v-5M13 4h7v7M20 4l-9 9"/>',
  pencil: '<path d="M4 20l1-4.5L16 4.5l3.5 3.500L8.500 19z"/>',
  dot: '<circle cx="12" cy="12" r="5"/>',
  hourglass: '<path d="M7 4h10M7 20h10M8 4v3l4 5 4-5V4M8 20v-3l4-5 4 5v3"/>',
  warn: '<path d="M12 4l9 16H3zM12 10v4.5M12 17.5v.01"/>',
  trash: '<path d="M5 7h14M10 7V4.5h4V7M7 7l1 12.5h8L17 7"/>',
  reload: '<path d="M19 12a7 7 0 1 1-2.100-5M19 4.500V8h-3.500"/>',
} as const;

export type IconName = keyof typeof ICONS;
