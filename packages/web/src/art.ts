const paths: Record<string,string> = {
  more:'M4.75 12a.75.75 0 1 1-1.5 0 .75.75 0 1 1 1.5 0Zm8 0a.75.75 0 1 1-1.5 0 .75.75 0 1 1 1.5 0Zm8 0a.75.75 0 1 1-1.5 0 .75.75 0 1 1 1.5 0Z',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2M12 20v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  moon:'M20.5 14A9 9 0 0 1 10 3a9 9 0 1 0 10.5 11Z',
  folder:'M2 18V6q0-2 2-2h5l2 3h9q2 0 2 2v9q0 2-2 2H4q-2 0-2-2ZM2 10h20',
  pin:'M8 3h8m-7 0v7l-4 5h14l-4-5V3m-3 12v6',
  plusCircle:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12h9M12 7.5v9',
  copy:'M8 11q0-3 3-3h7q3 0 3 3v7q0 3-3 3h-7q-3 0-3-3ZM4 16q-1-.5-1-3V6q0-3 3-3h7q2 0 3 1.5',
  sliders:'M4 7h4m4 0h8M4 17h9m4 0h3M12 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm5 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  compose:'M13 4H6Q3 4 3 7v11q0 3 3 3h11q3 0 3-3v-7M9 15l.7-4L18 2.7a2.3 2.3 0 0 1 3.3 3.2L13 14.3Z',
  uni:'M12 2.5a9.5 9.5 0 1 1-9.5 9.5A9.5 9.5 0 0 1 12 2.5Zm0 0v19M15 5v14m2.6-12.5v11M20 9v6',
  server:'M3 4h18v6H3zM3 14h18v6H3zM6 7h1M6 17h1',
  adjust:'M4 6h16M7 12h10M10 18h4',
  command:'M8 8H5a3 3 0 1 1 3-3v14a3 3 0 1 1-3-3h14a3 3 0 1 1-3 3V5a3 3 0 1 1 3 3Z',
  menu:'M3 6h18M3 12h18M3 18h18', panel:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16',
  home:'M3 4h7v7H3zM14 4h7v5h-7zM3 15h7v5H3zM14 13h7v7h-7z',
  tasks:'M9 6h12M9 12h12M9 18h12M2.8 5.8l1.3 1.3L6.6 4M2.8 11.8l1.3 1.3L6.6 10M2.8 17.8l1.3 1.3L6.6 16',
  shield:'M12 2 3.8 5v6c0 5.7 4.4 9 8.2 11 3.8-2 8.2-5.3 8.2-11V5ZM8.7 11.9l2.3 2.4 4.9-5',
  pc:'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v10A1.5 1.5 0 0 1 20 17H4a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 4 4ZM12 17v3.5M8 21h8',
  chat:'M20.6 11.5a8.9 8.9 0 0 1-9 8.7 9.8 9.8 0 0 1-4-.8L3 21l1.5-4.4a8.5 8.5 0 0 1-1.6-5.1 8.9 8.9 0 0 1 17.7 0Z',
  book:'M12 6C9 3.8 5.3 3.7 2.4 4.8v14.3c3.3-1.1 6.1-1 9.6.9 3.5-1.9 6.3-2 9.6-.9V4.8C18.7 3.7 15 3.8 12 6ZM12 6v14',
  search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5', plus:'M5 12h14M12 5v14',
  gear:'m10 2.7 4 0 .7 2.5 2.1 1.2 2.5-.6 2 3.4-1.8 2v1.7l1.8 2-2 3.4-2.5-.6-2.1 1.2-.7 2.5h-4l-.7-2.5-2.1-1.2-2.5.6-2-3.4 1.8-2v-1.7l-1.8-2 2-3.4 2.5.6 2.1-1.2ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 0 1 6.6 0Z',
  flask:'M9 3h6M10 3v6l-6.1 9.5A1.7 1.7 0 0 0 5.5 21h13a1.7 1.7 0 0 0 1.6-2.5L14 9V3M7.2 14h9.6',
  down:'m6 9 6 6 6-6',right:'m9 6 6 6-6 6',back:'M20 12H4m7-7-7 7 7 7',arrow:'M4 12h16m-7-7 7 7-7 7',up:'M12 20V4m-7 7 7-7 7 7',close:'M6 6l12 12M18 6 6 18',
  attach:'m20 11-8.4 8.4a5.6 5.6 0 1 1-8-8L13 2.8a3.8 3.8 0 0 1 5.4 5.4l-9.2 9.1a2 2 0 1 1-2.8-2.8l8.5-8.3',
  route:'M5.5 14V9.5a4 4 0 0 1 4-4H18m-3.2-3.2L18 5.5l-3.2 3.2M9 12h5.5a4 4 0 0 1 4 4v5m-3-3 3 3 3-3M8 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  wand:'M10 3 8 9 2 11l6 2 2 6 2-6 6-2-6-2ZM19 2v5m-2.5-2.5h5M18 16v6m-3-3h6',
  code:'m7 6-6 6 6 6M17 6l6 6-6 6M14 4l-4 16',
  doc:'M6 2.5h8L20 8v12a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 20V4.5A2 2 0 0 1 6 2.5ZM14 3v5h5M8 12h8m-8 4h6',
  pulse:'M2 12h5l3-9 4 18 3-9h5',branch:'M6 3v12M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM9 18c6.3 0 9-3.5 9-9',
  check:'m5 12 4.5 4.5L19 7',done:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12l3 3.2 6-6',
  clock:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  load:'M21.5 12a9.5 9.5 0 1 1-9.5-9.5M16.3 3.5l.2.1m3.6 3.1.1.2', stop:'M5 5h14v14H5Z',
  archive:'M3 4h18v5H3zM5 9v11h14V9m-9 4h4',plane:'M3 10l18-8-7 20-3.5-8.5L3 10Zm7.5 3.5L20 3',
  warn:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7v6m0 4v.1',edit:'m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1ZM14.5 5.5l4 4',
  play:'M6 3.5 20 12 6 20.5Z',restore:'M3 4v6h6M3.3 10A9 9 0 1 1 5 17',download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  layers:'M12 3 2 8l10 5 10-5ZM2 12l10 5 10-5M2 16l10 5 10-5'
};
export const icon = (name:string,cls='') => `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;

// Flowing strokes in negative space, shared by the wordmark and conversation avatar.
export const logo = `<svg class="logo" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true"><path transform="rotate(0 24 24)" d="M4 22C4 9 12 3 23 3C11 13 23 30 4 36Z"/><path transform="rotate(180 24 24)" d="M4 22C4 9 12 3 23 3C11 13 23 30 4 36Z"/><path d="M9 40C23 32 16 11 39 8C25 16 32 37 9 40Z"/></svg>`;
export const hardware = (os:string) => icon(os==="linux"?"server":"pc","lg");
export const avatar = '<span class="avatar" aria-hidden="true">J</span>';
export const navIcon = (name:string) => `<span class="nav-symbol ${name}">${icon(name)}</span>`;
