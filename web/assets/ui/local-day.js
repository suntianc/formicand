// Use the viewer's wall clock, even when connected to a remote execution host.
export function localDay(now = new Date()) {
  const hour = now.getHours();
  if (hour < 5) return { period: "evening", until: 5 };
  if (hour < 12) return { period: "morning", until: 12 };
  if (hour < 18) return { period: "afternoon", until: 18 };
  return { period: "evening", until: 24 + 5 };
}

export function nextPeriodDelay(now, until) {
  // Setting a local hour also handles a change in UTC offset overnight.
  const next = new Date(now);
  return next.setHours(until, 0, 0, 0) - now.getTime();
}
