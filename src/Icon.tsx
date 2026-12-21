const paths = {
  All: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  Mention: "M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2Z M7 8h10 M7 12h6",
  Service: "M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5",
  Exit: "M11 3H4v18h7 M9 12h13 M17 7l5 5-5 5",
  Node: "M15 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M8 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M22 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M8 18h8 M6.5 15.4 10.5 7.6 M17.5 15.4 13.5 7.6",
  "FIPS site": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2c-5.5 4-5.5 16 0 20 5.5-4 5.5-16 0-20",
  WebSocket: "M8 6l-6 6 6 6 M16 6l6 6-6 6 M14 4l-4 16",
  Search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0 M16 16l5.5 5.5",
  Clear: "M6 6l12 12 M18 6 6 18",
  Info: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v5 M12 7.5v.1",
  Settings: "M3 7h3 M12 7h9 M3 17h9 M18 17h3 M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M18 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  Back: "M10 5 3 12l7 7 M3 12h18",
  Copy: "M8 8h13v13H8z M3 16V3h13",
  Scan: "M8 3H3v5 M16 3h5v5 M8 21H3v-5 M16 21h5v-5 M2 12h5l3-5 4 10 3-5h5",
}

export function Icon({name}: {name: keyof typeof paths}) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}
