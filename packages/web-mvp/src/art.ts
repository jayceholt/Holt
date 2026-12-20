const paths = {
  chat: "M20.6 11.5a8.9 8.9 0 0 1-9 8.7 9.8 9.8 0 0 1-4-.8L3 21l1.5-4.4a8.5 8.5 0 0 1-1.6-5.1 8.9 8.9 0 0 1 17.7 0Z",
  tasks: "M9 6h12M9 12h12M9 18h12M2.8 5.8l1.3 1.3L6.6 4M2.8 11.8l1.3 1.3L6.6 10M2.8 17.8l1.3 1.3L6.6 16",
  shield: "M12 2 3.8 5v6c0 5.7 4.4 9 8.2 11 3.8-2 8.2-5.3 8.2-11V5ZM8.7 11.9l2.3 2.4 4.9-5",
  menu: "M3 6h18M3 12h18M3 18h18",
  close: "M6 6l12 12M18 6 6 18",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2M12 20v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  moon: "M20.5 14A9 9 0 0 1 10 3a9 9 0 1 0 10.5 11Z",
  uni: "M12 2.5a9.5 9.5 0 1 1-9.5 9.5A9.5 9.5 0 0 1 12 2.5Zm0 0v19M15 5v14m2.6-12.5v11M20 9v6",
  restore: "M3 4v6h6M3.3 10A9 9 0 1 1 5 17",
  route: "M5.5 14V9.5a4 4 0 0 1 4-4H18m-3.2-3.2L18 5.5l-3.2 3.2M9 12h5.5a4 4 0 0 1 4 4v5m-3-3 3 3 3-3M8 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  wand: "M10 3 8 9 2 11l6 2 2 6 2-6 6-2-6-2ZM19 2v5m-2.5-2.5h5M18 16v6m-3-3h6",
  code: "m7 6-6 6 6 6M17 6l6 6-6 6M14 4l-4 16",
  right: "m9 6 6 6-6 6",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  up: "M12 20V4m-7 7 7-7 7 7",
  check: "m5 12 4.5 4.5L19 7",
  done: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12l3 3.2 6-6",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2",
  load: "M21.5 12a9.5 9.5 0 1 1-9.5-9.5M16.3 3.5l.2.1m3.6 3.1.1.2",
  stop: "M5 5h14v14H5Z",
  archive: "M3 4h18v5H3zM5 9v11h14V9m-9 4h4",
  warn: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7v6m0 4v.1",
  play: "M6 3.5 20 12 6 20.5Z",
  doc: "M6 2.5h8L20 8v12a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 20V4.5A2 2 0 0 1 6 2.5ZM14 3v5h5M8 12h8m-8 4h6",
  branch: "M6 3v12M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM9 18c6.3 0 9-3.5 9-9",
  swap: "M3 7h17l-4-4m5 14H4l4 4",
  external: "M14 4h6v6M20 4l-9 9M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5",
};

export type IconName = keyof typeof paths;

export const icon = (name: IconName, size: "" | "sm" | "lg" | "spin" = "") =>
  `<svg class="ico ${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;

export const navIcon = (name: "chat" | "tasks" | "shield") =>
  `<span class="nav-symbol ${name}">${icon(name)}</span>`;

// Flowing strokes in negative space, shared by the wordmark and conversation avatar.
export const logo = `<svg class="logo" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true"><path transform="rotate(0 24 24)" d="M4 22C4 9 12 3 23 3C11 13 23 30 4 36Z"/><path transform="rotate(180 24 24)" d="M4 22C4 9 12 3 23 3C11 13 23 30 4 36Z"/><path d="M9 40C23 32 16 11 39 8C25 16 32 37 9 40Z"/></svg>`;
