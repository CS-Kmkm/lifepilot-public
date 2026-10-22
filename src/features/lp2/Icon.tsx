// Restrained line icons for the LP2 shell. Decorative only: every use sits next to visible text,
// so each icon is hidden from assistive technology. No icon font, image or network request.
const paths = {
  exercise: "M6 5v14M3 8v8M18 5v14M21 8v8M6 12h12",
  home: "M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z",
  records: "M7 4h10a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM9 9h6M9 13h6M9 17h3",
  calendar: "M5 6h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM4 10h16M8 4v4M16 4v4",
  food: "M4 12h16a8 8 0 0 1-16 0zM9 8c0-1.5 1-2 1-3.5M13 8c0-1.5 1-2 1-3.5",
  household: "M9 3h5v4l2 2v11a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V9l2-2zM9 7h5M7 13h9",
  sleep: "M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5z",
  time: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7v5l3.5 2",
  money: "M4 7h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM16 12.5h2M3 10h18",
  inventory: "M4 8 12 4l8 4v9l-8 4-8-4zM4 8l8 4 8-4M12 12v9",
  plus: "M12 5v14M5 12h14",
  bag: "M6 8h12l-1 12H7zM9 8V6a3 3 0 0 1 6 0v2",
  menu: "M4 7h16M4 12h16M4 17h16",
  close: "M6 6l12 12M18 6 6 18",
  arrow: "M5 12h14M13 6l6 6-6 6",
  alert: "M12 4 21 20H3zM12 10v4M12 17h.01",
  leaf: "M5 19c0-8 5-13 14-14-1 9-6 14-14 14zM5 19l7-7",
} as const;
export type IconName = keyof typeof paths;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg className="lp2-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={paths[name]} />
    </svg>
  );
}
